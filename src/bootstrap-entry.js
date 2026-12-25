"use strict";

/* global Zotero, IOUtils, PathUtils, Services, APP_SHUTDOWN */
/* global LastClosedPdfController */

const PLUGIN_TAG = "LastClosedPdf";
const STATE_FILENAME = "last-closed-pdf.json";

let controller = null;
let notifierID = null;
let quitObserverRegistered = false;
let readerWindowListenerRegistered = false;
let nextReaderWinSeq = 1;
const patchedWindows = new WeakMap();
const trackedWindows = new Set();
const unloadingMarkedWindows = new WeakSet();
const readerWindowIds = new WeakMap();

function logDebug(msg, err) {
	if (typeof Zotero === "undefined") {
		return;
	}
	if (err) {
		Zotero.logError(new Error(`[${PLUGIN_TAG}] ${msg}: ${err.message || err}`));
	} else {
		Zotero.debug(`[${PLUGIN_TAG}] ${msg}`);
	}
}

function getStateFilePath() {
	const baseDir =
		(Zotero.Profile && Zotero.Profile.dir) ||
		(Zotero.DataDirectory && Zotero.DataDirectory.dir);
	return PathUtils.join(baseDir, STATE_FILENAME);
}

function createStorageAdapter() {
	const filePath = getStateFilePath();
	const tmpPath = `${filePath}.tmp`;
	return {
		async read() {
			if (!(await IOUtils.exists(filePath))) {
				return null;
			}
			return await IOUtils.readUTF8(filePath);
		},
		async write(content) {
			await IOUtils.writeUTF8(filePath, content, { tmpPath });
		},
	};
}

function createHostBridge() {
	return {
		getItemSync(itemID) {
			try {
				return Zotero.Items.get(itemID) || null;
			} catch (_e) {
				return null;
			}
		},
		async getItemAsync(itemID) {
			try {
				return (await Zotero.Items.getAsync(itemID)) || null;
			} catch (_e) {
				return null;
			}
		},
		async getItemByLibraryAndKey(libraryID, key) {
			try {
				let item = Zotero.Items.getByLibraryAndKey(libraryID, key);
				if (!item && typeof Zotero.Items.getByLibraryAndKeyAsync === "function") {
					item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
				}
				return item || null;
			} catch (_e) {
				return null;
			}
		},
		isLinkedURLAttachment(attachment) {
			try {
				return (
					Zotero.Attachments &&
					attachment.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL
				);
			} catch (_e) {
				return false;
			}
		},
		isTabStillOpen(tabID) {
			return Boolean(findTabInfoAcrossWindows(tabID));
		},
	};
}

function collectWindowTabs(win) {
	const tabsApi = win && win.Zotero_Tabs;
	const rawTabs = tabsApi && Array.isArray(tabsApi._tabs) ? tabsApi._tabs : [];
	const selectedID = tabsApi ? tabsApi.selectedID : null;
	const windowID = tabsApi ? tabsApi._windowID || null : null;
	const hasLibraryTab = rawTabs.some(
		(t) => t && (t.type === "library" || t.type === "library-unloaded" || t.id === "zotero-pane")
	);
	const tabs = rawTabs.map((t) => ({
		tabID: t.id,
		type: t.type,
		itemID: t.data ? t.data.itemID : null,
		windowID,
		isSelected: t.id === selectedID,
	}));
	return { windowID, hasLibraryTab, tabs };
}

function findTabInfoAcrossWindows(tabID) {
	const windows = typeof Zotero.getMainWindows === "function" ? Zotero.getMainWindows() : [];
	for (const win of windows) {
		const tabsApi = win && win.Zotero_Tabs;
		if (!tabsApi || !Array.isArray(tabsApi._tabs)) {
			continue;
		}
		const tab = tabsApi._tabs.find((t) => t && t.id === tabID);
		if (tab) {
			return {
				tabID: tab.id,
				type: tab.type,
				itemID: tab.data ? tab.data.itemID : null,
				windowID: tabsApi._windowID || null,
			};
		}
	}
	return null;
}

function markWindowUnloadingOnce(win) {
	if (!controller || !win || unloadingMarkedWindows.has(win)) {
		return;
	}
	unloadingMarkedWindows.add(win);
	try {
		const info = collectWindowTabs(win);
		controller.onMainWindowUnloading(info);
	} catch (err) {
		logDebug("Error marking window unloading", err);
	}
}

function patchWindow(win) {
	if (!win || !controller || patchedWindows.has(win)) {
		return;
	}
	const pane = win.ZoteroPane;
	if (!pane || typeof pane.viewItems !== "function") {
		return;
	}

	const origViewItems = pane.viewItems;
	const wrappedViewItems = async function (items, event, options = {}) {
		let mappedItems = items;
		if (controller && Array.isArray(items) && items.length > 0) {
			const resolved = await controller.resolveItemsForView(items);
			mappedItems = win.Array && typeof win.Array.from === "function"
				? win.Array.from(resolved)
				: resolved;
		}
		return origViewItems.call(this, mappedItems, event, options);
	};

	// In Zotero 10, ZoteroPane.destroy() calls Zotero_Tabs.closeAll() during window unload
	// before onMainWindowUnload fires. Capture-phase listeners catch unload beforehand.
	const onUnloadCapture = () => {
		markWindowUnloadingOnce(win);
	};
	if (typeof win.addEventListener === "function") {
		win.addEventListener("pagehide", onUnloadCapture, true);
		win.addEventListener("unload", onUnloadCapture, true);
	}

	pane.viewItems = wrappedViewItems;
	patchedWindows.set(win, { pane, origViewItems, wrappedViewItems, onUnloadCapture });
	trackedWindows.add(win);
	logDebug("Patched ZoteroPane.viewItems on main window");
}

function unpatchWindow(win) {
	if (!win) {
		return;
	}
	const record = patchedWindows.get(win);
	if (record) {
		try {
			if (record.pane && record.pane.viewItems === record.wrappedViewItems) {
				record.pane.viewItems = record.origViewItems;
			}
			if (record.onUnloadCapture && typeof win.removeEventListener === "function") {
				win.removeEventListener("pagehide", record.onUnloadCapture, true);
				win.removeEventListener("unload", record.onUnloadCapture, true);
			}
		} catch (err) {
			logDebug("Error restoring ZoteroPane.viewItems", err);
		}
		patchedWindows.delete(win);
	}
	trackedWindows.delete(win);
}

/**
 * Track standalone ReaderWindow instances (`chrome://zotero/content/reader.xhtml`, used in
 * Zotero 7-10 when opening a PDF in a separate window) so they participate in crash recovery.
 */
function trackStandaloneReaderWindow(domWindow) {
	if (!controller || !domWindow || readerWindowIds.has(domWindow)) {
		return;
	}
	const itemID = domWindow.reader && domWindow.reader.itemID;
	if (!itemID) {
		return;
	}
	const syntheticTabID = `reader-window-${nextReaderWinSeq++}`;
	readerWindowIds.set(domWindow, syntheticTabID);
	controller.onTabAdd(syntheticTabID, {
		type: "reader",
		itemID,
		windowID: syntheticTabID,
	});
}

const readerWindowListener = {
	onOpenWindow(xulWindow) {
		try {
			const domWindow = xulWindow && xulWindow.docShell && xulWindow.docShell.domWindow;
			if (!domWindow || typeof domWindow.addEventListener !== "function") {
				return;
			}
			const onReady = () => {
				domWindow.removeEventListener("load", onReady, false);
				if (domWindow.location && domWindow.location.href === "chrome://zotero/content/reader.xhtml") {
					trackStandaloneReaderWindow(domWindow);
				}
			};
			domWindow.addEventListener("load", onReady, false);
		} catch (err) {
			logDebug("Error tracking opened reader window", err);
		}
	},
	onCloseWindow(xulWindow) {
		try {
			const domWindow = xulWindow && xulWindow.docShell && xulWindow.docShell.domWindow;
			if (!domWindow || !readerWindowIds.has(domWindow)) {
				return;
			}
			const syntheticTabID = readerWindowIds.get(domWindow);
			readerWindowIds.delete(domWindow);
			if (controller) {
				controller.onTabClose([syntheticTabID]);
			}
		} catch (err) {
			logDebug("Error handling closed reader window", err);
		}
	},
};

const notifierObserver = {
	notify(event, type, ids, extraData) {
		if (!controller) {
			return;
		}
		try {
			if (type === "file") {
				if (event === "close") {
					controller.onFileClose(ids);
				}
				return;
			}

			if (type === "tab") {
				if (event === "add") {
					for (const tabID of ids) {
						const meta = (extraData && extraData[tabID]) || findTabInfoAcrossWindows(tabID) || {};
						controller.onTabAdd(tabID, meta);
					}
				} else if (event === "select" || event === "load") {
					for (const tabID of ids) {
						const meta = (extraData && extraData[tabID]) || {};
						const fallback = meta.itemID ? null : findTabInfoAcrossWindows(tabID);
						controller.onTabActivate(tabID, {
							itemID: meta.itemID || (fallback && fallback.itemID) || null,
							windowID: meta.windowID || (fallback && fallback.windowID) || null,
							type: meta.type || (fallback && fallback.type) || null,
						});
					}
				} else if (event === "close") {
					controller.onTabClose(ids);
				}
			}
		} catch (err) {
			logDebug(`Error handling notifier event ${type}/${event}`, err);
		}
	},
};

const quitObserver = {
	observe(_subject, topic) {
		if (topic === "quit-application-granted" && controller) {
			controller.markAppQuitting();
		}
	},
};

function install() {}

function uninstall() {}

async function startup(_data, _reason) {
	if (controller) {
		return;
	}

	controller = new LastClosedPdfController({
		storage: createStorageAdapter(),
		host: createHostBridge(),
		log: logDebug,
	});

	// Register observers immediately so restored tabs added during startup are captured
	notifierID = Zotero.Notifier.registerObserver(
		notifierObserver,
		["file", "tab"],
		PLUGIN_TAG
	);

	try {
		Services.obs.addObserver(quitObserver, "quit-application-granted");
		quitObserverRegistered = true;
	} catch (err) {
		logDebug("Could not register quit-application-granted observer", err);
	}

	try {
		if (Services.wm && typeof Services.wm.addListener === "function") {
			Services.wm.addListener(readerWindowListener);
			readerWindowListenerRegistered = true;
		}
	} catch (err) {
		logDebug("Could not register reader window listener", err);
	}

	await controller.init();

	// Support hot-install / hot-enable on already-open main windows & standalone reader windows
	const windows = typeof Zotero.getMainWindows === "function" ? Zotero.getMainWindows() : [];
	for (const win of windows) {
		patchWindow(win);
		const { tabs } = collectWindowTabs(win);
		await controller.seedExistingTabs(tabs);
	}
	try {
		if (Services.wm && typeof Services.wm.getEnumerator === "function") {
			const enumerator = Services.wm.getEnumerator(null);
			while (enumerator.hasMoreElements()) {
				const win = enumerator.getNext();
				if (win && win.location && win.location.href === "chrome://zotero/content/reader.xhtml") {
					trackStandaloneReaderWindow(win);
				}
			}
		}
	} catch (err) {
		logDebug("Could not enumerate existing reader windows", err);
	}

	logDebug("Plugin started");
}

function onMainWindowLoad({ window }) {
	if (!controller || !window) {
		return;
	}
	patchWindow(window);
	const { tabs } = collectWindowTabs(window);
	if (tabs.length > 0) {
		controller.seedExistingTabs(tabs).catch((err) => {
			logDebug("Error seeding existing tabs on window load", err);
		});
	}
}

function onMainWindowUnload({ window }) {
	markWindowUnloadingOnce(window);
	unpatchWindow(window);
}

async function shutdown(_data, reason) {
	for (const win of Array.from(trackedWindows)) {
		unpatchWindow(win);
	}

	if (notifierID) {
		try {
			Zotero.Notifier.unregisterObserver(notifierID);
		} catch (err) {
			logDebug("Error unregistering notifier observer", err);
		}
		notifierID = null;
	}

	if (quitObserverRegistered) {
		try {
			Services.obs.removeObserver(quitObserver, "quit-application-granted");
		} catch (err) {
			logDebug("Error removing quit observer", err);
		}
		quitObserverRegistered = false;
	}

	if (readerWindowListenerRegistered) {
		try {
			Services.wm.removeListener(readerWindowListener);
		} catch (err) {
			logDebug("Error removing reader window listener", err);
		}
		readerWindowListenerRegistered = false;
	}

	if (controller) {
		const isAppShutdown = typeof APP_SHUTDOWN !== "undefined" && reason === APP_SHUTDOWN;
		const activeController = controller;
		controller = null;
		await activeController.shutdown({ isAppShutdown });
	}

	logDebug("Plugin shut down");
}
