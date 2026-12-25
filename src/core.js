"use strict";

/**
 * Pure, host-agnostic core for Last Closed PDF.
 *
 * Design principles:
 * 1. Scheme A only: resolves regular items to their last closed PDF attachment at
 *    viewItems time without overriding getBestAttachment() or mutating item metadata.
 * 2. PDF attachments only: snapshots, EPUBs, standalone PDFs, notes, and linked URLs
 *    are ignored.
 * 3. Record on close only: opening or switching tabs never modifies `lastClosed`.
 * 4. Crash recovery: actively opened/focused PDF tabs are durably journaled in a
 *    separate `openSession` map with a `cleanShutdown` flag. If the previous session
 *    crashed (`cleanShutdown === false`), any actively viewed open PDFs newer than
 *    the existing `lastClosed` timestamp are promoted to `lastClosed` on startup.
 */

const STATE_VERSION = 1;
const DEFAULT_OPEN_SESSION_DEBOUNCE_MS = 250;

function makeCompositeKey(libraryID, itemKey) {
	return `${libraryID}:${itemKey}`;
}

function createEmptyState() {
	return {
		version: STATE_VERSION,
		cleanShutdown: true,
		lastClosed: {},
		openSession: {},
	};
}

function sanitizeLoadedState(raw) {
	if (!raw || typeof raw !== "object") {
		return createEmptyState();
	}
	const lastClosed = {};
	if (raw.lastClosed && typeof raw.lastClosed === "object") {
		for (const [parentKey, rec] of Object.entries(raw.lastClosed)) {
			if (
				rec &&
				typeof rec === "object" &&
				typeof rec.attachmentKey === "string" &&
				rec.attachmentKey.length > 0
			) {
				lastClosed[parentKey] = {
					attachmentKey: rec.attachmentKey,
					updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
				};
			}
		}
	}

	const openSession = {};
	if (raw.openSession && typeof raw.openSession === "object") {
		for (const [tabID, entry] of Object.entries(raw.openSession)) {
			if (
				entry &&
				typeof entry === "object" &&
				typeof entry.parentCompositeKey === "string" &&
				entry.parentCompositeKey.length > 0 &&
				typeof entry.attachmentKey === "string" &&
				entry.attachmentKey.length > 0
			) {
				openSession[tabID] = {
					parentCompositeKey: entry.parentCompositeKey,
					attachmentKey: entry.attachmentKey,
					itemID: entry.itemID ?? null,
					windowID: entry.windowID ?? null,
					lastActiveAt: Number.isFinite(entry.lastActiveAt) ? entry.lastActiveAt : 0,
				};
			}
		}
	}

	return {
		version: STATE_VERSION,
		cleanShutdown: raw.cleanShutdown !== false,
		lastClosed,
		openSession,
	};
}

/**
 * Serialized, atomic persistence wrapper around a host file storage adapter.
 * Ensures concurrent write requests never race on the temporary file path.
 */
class SerializedStatePersistence {
	/**
	 * @param {object} storage
	 * @param {() => Promise<string|null>} storage.read
	 * @param {(content: string) => Promise<void>} storage.write
	 * @param {(msg: string, err?: unknown) => void} [logger]
	 */
	constructor(storage, logger = () => {}) {
		this._storage = storage;
		this._logger = logger;
		this._inFlight = null;
		this._pendingPayload = null;
		this._debounceTimer = null;
		this._debouncePayloadProvider = null;
	}

	async load() {
		try {
			const text = await this._storage.read();
			if (!text) {
				return createEmptyState();
			}
			const parsed = JSON.parse(text);
			return sanitizeLoadedState(parsed);
		} catch (err) {
			this._logger("Failed to load state file; starting with empty state", err);
			return createEmptyState();
		}
	}

	scheduleSave(payloadProvider, delayMs) {
		this._debouncePayloadProvider = payloadProvider;
		if (delayMs <= 0) {
			this._clearDebounceTimer();
			const payload = payloadProvider();
			this._debouncePayloadProvider = null;
			return this._enqueueWrite(payload);
		}
		this._clearDebounceTimer();
		this._debounceTimer = setTimeout(() => {
			this._debounceTimer = null;
			const provider = this._debouncePayloadProvider;
			this._debouncePayloadProvider = null;
			if (provider) {
				this._enqueueWrite(provider()).catch((err) => {
					this._logger("Debounced save failed", err);
				});
			}
		}, delayMs);
		return Promise.resolve();
	}

	async flushNow(payloadProvider) {
		this._clearDebounceTimer();
		this._debouncePayloadProvider = null;
		const payload = payloadProvider();
		await this._enqueueWrite(payload);
	}

	cancelPendingTimer() {
		this._clearDebounceTimer();
		this._debouncePayloadProvider = null;
	}

	_clearDebounceTimer() {
		if (this._debounceTimer !== null) {
			clearTimeout(this._debounceTimer);
			this._debounceTimer = null;
		}
	}

	_enqueueWrite(payload) {
		this._pendingPayload = payload;
		if (!this._inFlight) {
			this._inFlight = this._drainQueue().finally(() => {
				this._inFlight = null;
			});
		}
		return this._inFlight;
	}

	async _drainQueue() {
		while (this._pendingPayload !== null) {
			const next = this._pendingPayload;
			this._pendingPayload = null;
			try {
				await this._storage.write(JSON.stringify(next, null, 2));
			} catch (err) {
				this._logger("Failed to persist state file", err);
			}
		}
	}
}

/**
 * Core controller implementing:
 * - Tab / file close tracking (PDF only, record on close only)
 * - Active open-session journaling for crash recovery
 * - Microtask close batching (distinguishing manual close vs bulk window unload)
 * - Regular item -> last closed PDF resolution for ZoteroPane.viewItems
 */
class LastClosedPdfController {
	/**
	 * @param {object} deps
	 * @param {object} deps.storage - { read(): Promise<string|null>, write(text: string): Promise<void> }
	 * @param {object} deps.host - Zotero item/window query bridge
	 * @param {() => number} [deps.now] - Monotonic/wall clock provider
	 * @param {number} [deps.openSessionDebounceMs]
	 * @param {(msg: string, err?: unknown) => void} [deps.log]
	 */
	constructor({
		storage,
		host,
		now = () => Date.now(),
		openSessionDebounceMs = DEFAULT_OPEN_SESSION_DEBOUNCE_MS,
		log = () => {},
	}) {
		this._host = host;
		this._now = now;
		this._openSessionDebounceMs = openSessionDebounceMs;
		this._log = log;
		this._persistence = new SerializedStatePersistence(storage, log);

		this._state = createEmptyState();
		this._initialized = false;
		this._shuttingDown = false;
		this._appQuitting = false;

		// In-memory map of all known reader tabs (including untouched restored reader-unloaded tabs)
		// tabID -> { tabID, itemID, windowID, parentCompositeKey, attachmentKey, touched, lastActiveAt }
		this._knownTabs = new Map();

		// Tabs belonging to a window currently executing onMainWindowUnload -> Zotero_Tabs.closeAll()
		// tabID -> { isBulkUnload: boolean }
		this._unloadingTabs = new Map();

		// Macrotask batch queue for close events occurring within the same close cycle
		this._pendingCloses = [];
		this._closeBatchTimer = null;

		this._readyResolve = null;
		this.readyPromise = new Promise((resolve) => {
			this._readyResolve = resolve;
		});
	}

	get state() {
		return this._state;
	}

	get knownTabs() {
		return this._knownTabs;
	}

	/**
	 * Load persisted state, run crash recovery if the previous session did not exit cleanly,
	 * and mark the current session as active (`cleanShutdown: false`).
	 */
	async init() {
		if (this._initialized) {
			return;
		}
		const loaded = await this._persistence.load();
		const recoveredCount = this._recoverFromCrashIfNeeded(loaded);
		this._state = {
			version: STATE_VERSION,
			cleanShutdown: false,
			lastClosed: loaded.lastClosed,
			openSession: {},
		};
		this._initialized = true;

		if (recoveredCount > 0) {
			this._log(`Recovered ${recoveredCount} open PDF record(s) from previous crashed session`);
		}

		await this._persistence.flushNow(() => this._snapshotState());
		this._readyResolve();
	}

	/**
	 * Promote actively opened/viewed PDFs left behind in `openSession` if `cleanShutdown === false`.
	 */
	_recoverFromCrashIfNeeded(loaded) {
		if (loaded.cleanShutdown) {
			return 0;
		}
		const entries = Object.values(loaded.openSession || {});
		if (!entries.length) {
			return 0;
		}

		// Pick the most recently active open PDF per parent item
		const bestByParent = new Map();
		for (const entry of entries) {
			const prev = bestByParent.get(entry.parentCompositeKey);
			if (!prev || entry.lastActiveAt >= prev.lastActiveAt) {
				bestByParent.set(entry.parentCompositeKey, entry);
			}
		}

		let recoveredCount = 0;
		for (const [parentCompositeKey, entry] of bestByParent.entries()) {
			const existing = loaded.lastClosed[parentCompositeKey];
			const existingTime = existing ? existing.updatedAt : -1;
			if (entry.lastActiveAt > existingTime) {
				loaded.lastClosed[parentCompositeKey] = {
					attachmentKey: entry.attachmentKey,
					updatedAt: entry.lastActiveAt,
				};
				recoveredCount++;
			}
		}
		return recoveredCount;
	}

	/**
	 * Register tabs that already exist when the plugin starts (e.g. hot-install / enable)
	 * or when a new main window finishes loading.
	 *
	 * @param {Array<{ tabID: string, type: string, itemID: number, windowID?: string, isSelected?: boolean }>} tabs
	 */
	async seedExistingTabs(tabs) {
		if (!Array.isArray(tabs) || !tabs.length) {
			return;
		}
		await this.readyPromise;
		let sessionChanged = false;
		for (const tab of tabs) {
			if (!tab || !tab.tabID || !tab.itemID) {
				continue;
			}
			if (this._knownTabs.has(tab.tabID)) {
				continue;
			}
			const isLoadedReader = tab.type === "reader";
			const isUnloadedReader = tab.type === "reader-unloaded";
			if (!isLoadedReader && !isUnloadedReader) {
				continue;
			}
			const info = await this._resolvePdfInfoByItemID(tab.itemID);
			if (!info) {
				continue;
			}
			const touched = isLoadedReader || Boolean(tab.isSelected);
			const nowTs = this._now();
			const entry = {
				tabID: tab.tabID,
				itemID: tab.itemID,
				windowID: tab.windowID ?? null,
				parentCompositeKey: info.parentCompositeKey,
				attachmentKey: info.attachmentKey,
				touched,
				lastActiveAt: touched ? nowTs : 0,
			};
			this._knownTabs.set(tab.tabID, entry);
			if (touched) {
				this._state.openSession[tab.tabID] = this._toPersistedOpenEntry(entry);
				sessionChanged = true;
			}
		}
		if (sessionChanged) {
			this._scheduleOpenSessionSave();
		}
	}

	/**
	 * Handle a reader tab being added (`tab` / `add`).
	 * Does NOT touch `lastClosed`.
	 */
	async onTabAdd(tabID, { type, itemID, windowID } = {}) {
		if (!tabID || !itemID) {
			return;
		}
		const isLoadedReader = type === "reader";
		const isUnloadedReader = type === "reader-unloaded";
		if (!isLoadedReader && !isUnloadedReader) {
			return;
		}

		// Record placeholder synchronously so fast close before async resolution still knows itemID
		const provisional = {
			tabID,
			itemID,
			windowID: windowID ?? null,
			parentCompositeKey: null,
			attachmentKey: null,
			touched: isLoadedReader,
			lastActiveAt: isLoadedReader ? this._now() : 0,
		};
		this._knownTabs.set(tabID, provisional);

		const info = await this._resolvePdfInfoByItemID(itemID);
		const current = this._knownTabs.get(tabID);
		if (!current || current !== provisional) {
			return;
		}
		if (!info) {
			// Not a child PDF attachment of a regular item (e.g. snapshot, EPUB, standalone PDF)
			this._knownTabs.delete(tabID);
			return;
		}

		current.parentCompositeKey = info.parentCompositeKey;
		current.attachmentKey = info.attachmentKey;

		// Only persist freshly opened (loaded) reader tabs to openSession;
		// restored `reader-unloaded` tabs wait until the user actually focuses/loads them.
		if (current.touched) {
			await this.readyPromise;
			if (!this._knownTabs.has(tabID) || this._shuttingDown) {
				return;
			}
			this._state.openSession[tabID] = this._toPersistedOpenEntry(current);
			this._scheduleOpenSessionSave();
		}
	}

	/**
	 * Handle a tab being selected (`tab` / `select`) or loaded (`tab` / `load`).
	 * Updates `openSession` for crash recovery ONLY; never touches `lastClosed`.
	 */
	async onTabActivate(tabID, { itemID, windowID, type } = {}) {
		if (!tabID) {
			return;
		}
		let entry = this._knownTabs.get(tabID);
		if (!entry) {
			if (!itemID || (type && type !== "reader" && type !== "reader-unloaded")) {
				return;
			}
			const info = await this._resolvePdfInfoByItemID(itemID);
			if (!info) {
				return;
			}
			entry = {
				tabID,
				itemID,
				windowID: windowID ?? null,
				parentCompositeKey: info.parentCompositeKey,
				attachmentKey: info.attachmentKey,
				touched: true,
				lastActiveAt: this._now(),
			};
			this._knownTabs.set(tabID, entry);
		} else {
			entry.touched = true;
			entry.lastActiveAt = this._now();
			if (windowID) {
				entry.windowID = windowID;
			}
			if (!entry.parentCompositeKey && entry.itemID) {
				const info = await this._resolvePdfInfoByItemID(entry.itemID);
				if (!info) {
					this._knownTabs.delete(tabID);
					return;
				}
				entry.parentCompositeKey = info.parentCompositeKey;
				entry.attachmentKey = info.attachmentKey;
			}
		}

		await this.readyPromise;
		if (!this._knownTabs.has(tabID) || this._shuttingDown || !entry.parentCompositeKey) {
			return;
		}
		this._state.openSession[tabID] = this._toPersistedOpenEntry(entry);
		this._scheduleOpenSessionSave();
	}

	/**
	 * Mark application-wide quit (from `quit-application-granted`), so all subsequent
	 * window unloads are treated as bulk shutdown unloads rather than individual manual closes.
	 */
	markAppQuitting() {
		this._appQuitting = true;
	}

	/**
	 * Called from `onMainWindowUnload` right BEFORE Zotero calls `Zotero_Tabs.closeAll()`.
	 *
	 * @param {object} info
	 * @param {string|null} info.windowID
	 * @param {boolean} info.hasLibraryTab
	 * @param {Array<{ tabID: string, type: string, itemID?: number }>} info.tabs
	 */
	onMainWindowUnloading({ windowID = null, hasLibraryTab = true, tabs = [] } = {}) {
		const readerTabs = tabs.filter(
			(t) => t && t.tabID && (t.type === "reader" || t.type === "reader-unloaded")
		);
		// Closing a standalone reader window (no library tab, single reader tab) when NOT
		// quitting the entire app is an explicit close of that PDF.
		const isStandaloneSingleReader =
			!this._appQuitting && !hasLibraryTab && readerTabs.length === 1;
		const isBulkUnload = !isStandaloneSingleReader;

		for (const tab of readerTabs) {
			this._unloadingTabs.set(tab.tabID, { isBulkUnload, windowID });
		}
	}

	/**
	 * Handle `('close', 'file', itemIDs)` triggered by `ReaderInstance.uninit()`.
	 */
	onFileClose(itemIDs) {
		if (!Array.isArray(itemIDs) || !itemIDs.length) {
			return;
		}
		for (const itemID of itemIDs) {
			if (!itemID) {
				continue;
			}
			const matchedTab = this._findBestKnownTabForItemID(itemID);
			let parentCompositeKey = matchedTab?.parentCompositeKey ?? null;
			let attachmentKey = matchedTab?.attachmentKey ?? null;
			let touched = matchedTab ? matchedTab.touched : true;
			let lastActiveAt = matchedTab ? matchedTab.lastActiveAt : this._now();
			let isBulkUnload = this._appQuitting;

			if (matchedTab) {
				matchedTab.handledByFileClose = true;
				const unloadMeta = this._unloadingTabs.get(matchedTab.tabID);
				if (unloadMeta) {
					isBulkUnload = unloadMeta.isBulkUnload;
				}
				if (Object.prototype.hasOwnProperty.call(this._state.openSession, matchedTab.tabID)) {
					delete this._state.openSession[matchedTab.tabID];
				}
			}

			if (!parentCompositeKey || !attachmentKey) {
				const syncInfo = this._resolvePdfInfoByItemIDSync(itemID);
				if (!syncInfo) {
					continue;
				}
				parentCompositeKey = syncInfo.parentCompositeKey;
				attachmentKey = syncInfo.attachmentKey;
			} else if (!this._isAttachmentStillValidSync(itemID)) {
				// Avoid recording a PDF that was closed solely because it was deleted/trashed
				continue;
			}

			this._enqueueCloseEvent({
				tabID: matchedTab?.tabID ?? null,
				itemID,
				parentCompositeKey,
				attachmentKey,
				touched,
				lastActiveAt,
				isBulkUnload,
			});
		}
	}

	/**
	 * Handle `('close', 'tab', tabIDs)` triggered by `Zotero_Tabs.close()`.
	 * Cleans up `knownTabs` / `openSession` and catches unloaded reader tabs that
	 * do not have a loaded `ReaderInstance` (and thus do not fire `('close', 'file')`).
	 */
	onTabClose(tabIDs) {
		if (!Array.isArray(tabIDs) || !tabIDs.length) {
			return;
		}
		let openSessionModified = false;

		for (const tabID of tabIDs) {
			const entry = this._knownTabs.get(tabID);
			const unloadMeta = this._unloadingTabs.get(tabID);
			this._knownTabs.delete(tabID);
			this._unloadingTabs.delete(tabID);

			if (Object.prototype.hasOwnProperty.call(this._state.openSession, tabID)) {
				delete this._state.openSession[tabID];
				openSessionModified = true;
			}

			if (!entry) {
				continue;
			}

			// Already handled by onFileClose for this exact tab
			if (entry.handledByFileClose) {
				continue;
			}

			// Guard against drag/move of a reader tab to another window (`adoptIntoWindow`):
			// if another open tab still holds the exact same itemID, the reader was moved, not closed.
			if (entry.itemID && this._hasKnownTabForItemID(entry.itemID)) {
				continue;
			}

			// Unloaded reader tab closed without a ReaderInstance
			let parentCompositeKey = entry.parentCompositeKey;
			let attachmentKey = entry.attachmentKey;
			if (!parentCompositeKey || !attachmentKey) {
				const syncInfo = entry.itemID ? this._resolvePdfInfoByItemIDSync(entry.itemID) : null;
				if (!syncInfo) {
					continue;
				}
				parentCompositeKey = syncInfo.parentCompositeKey;
				attachmentKey = syncInfo.attachmentKey;
			} else if (entry.itemID && !this._isAttachmentStillValidSync(entry.itemID)) {
				continue;
			}

			const isBulkUnload = unloadMeta ? unloadMeta.isBulkUnload : this._appQuitting;
			this._enqueueCloseEvent({
				tabID,
				itemID: entry.itemID,
				parentCompositeKey,
				attachmentKey,
				touched: entry.touched,
				lastActiveAt: entry.lastActiveAt,
				isBulkUnload,
			});
		}

		if (openSessionModified && this._closeBatchTimer === null && !this._pendingCloses.length) {
			this._scheduleOpenSessionSave();
		}
	}

	_enqueueCloseEvent(ev) {
		this._pendingCloses.push(ev);
		if (this._closeBatchTimer === null) {
			// Macrotask coalescing guarantees all async Zotero.Notifier observers
			// for the same tab close batch finish before we commit.
			this._closeBatchTimer = setTimeout(() => {
				this._closeBatchTimer = null;
				this.flushCloseBatch();
			}, 0);
		}
	}

	/**
	 * Flush all close events collected in the current close cycle.
	 * Can also be called synchronously during shutdown.
	 */
	flushCloseBatch() {
		if (this._closeBatchTimer !== null) {
			clearTimeout(this._closeBatchTimer);
			this._closeBatchTimer = null;
		}
		if (!this._pendingCloses.length) {
			return false;
		}
		const batch = this._pendingCloses;
		this._pendingCloses = [];

		// Remove closed tabs from openSession if onFileClose ran without onTabClose
		for (const ev of batch) {
			if (ev.tabID && Object.prototype.hasOwnProperty.call(this._state.openSession, ev.tabID)) {
				delete this._state.openSession[ev.tabID];
			}
		}

		// Group close events by parent item
		const byParent = new Map();
		for (const ev of batch) {
			let list = byParent.get(ev.parentCompositeKey);
			if (!list) {
				list = [];
				byParent.set(ev.parentCompositeKey, list);
			}
			list.push(ev);
		}

		const commitTimestamp = this._now();
		let lastClosedChanged = false;

		for (const [parentCompositeKey, events] of byParent.entries()) {
			const manualCloses = events.filter((e) => !e.isBulkUnload);
			if (manualCloses.length > 0) {
				// Explicit close by user:
				// - Single tab close: always commit that exact PDF.
				// - Multiple tabs of the same parent closed in the same tick ("Close Other Tabs"):
				//   pick the one most recently focused by the user.
				let chosen = manualCloses[0];
				for (let i = 1; i < manualCloses.length; i++) {
					if (manualCloses[i].lastActiveAt >= chosen.lastActiveAt) {
						chosen = manualCloses[i];
					}
				}
				this._state.lastClosed[parentCompositeKey] = {
					attachmentKey: chosen.attachmentKey,
					updatedAt: commitTimestamp,
				};
				lastClosedChanged = true;
			} else {
				// Bulk window unload (`Zotero_Tabs.closeAll()` on window close / app quit):
				// Only consider tabs that were actually opened/focused in this session,
				// pick the most recently active one, and do not overwrite a more recent explicit close.
				const touchedBulk = events.filter((e) => e.touched);
				if (!touchedBulk.length) {
					continue;
				}
				let chosen = touchedBulk[0];
				for (let i = 1; i < touchedBulk.length; i++) {
					if (touchedBulk[i].lastActiveAt >= chosen.lastActiveAt) {
						chosen = touchedBulk[i];
					}
				}
				const existing = this._state.lastClosed[parentCompositeKey];
				const existingTime = existing ? existing.updatedAt : -1;
				if (chosen.lastActiveAt > existingTime) {
					this._state.lastClosed[parentCompositeKey] = {
						attachmentKey: chosen.attachmentKey,
						updatedAt: Math.max(commitTimestamp, chosen.lastActiveAt),
					};
					lastClosedChanged = true;
				}
			}
		}

		if (lastClosedChanged) {
			// Commit immediately to disk so even a crash right after closing never loses the record
			this._persistence.scheduleSave(() => this._snapshotState(), 0);
		} else if (!this._shuttingDown) {
			this._scheduleOpenSessionSave();
		}
		return lastClosedChanged;
	}

	/**
	 * Scheme A resolver for `ZoteroPane.viewItems(items, event, options)`.
	 * Replaces regular items that have a valid recorded last-closed PDF with that PDF attachment.
	 * Any invalid/stale record is lazily pruned and falls back cleanly to Zotero's native behavior.
	 *
	 * @param {Array<object>} items
	 * @returns {Promise<Array<object>>}
	 */
	async resolveItemsForView(items) {
		await this.readyPromise;
		let pruned = false;
		const resolved = [];

		for (const item of items) {
			try {
				if (!item || typeof item.isRegularItem !== "function" || !item.isRegularItem()) {
					resolved.push(item);
					continue;
				}
				const parentCompositeKey = makeCompositeKey(item.libraryID, item.key);
				const record = this._state.lastClosed[parentCompositeKey];
				if (!record) {
					resolved.push(item);
					continue;
				}

				const attachment = await this._host.getItemByLibraryAndKey(
					item.libraryID,
					record.attachmentKey
				);
				if (this._isValidChildPdfOfParent(attachment, item)) {
					resolved.push(attachment);
				} else {
					delete this._state.lastClosed[parentCompositeKey];
					pruned = true;
					resolved.push(item);
				}
			} catch (err) {
				this._log("Error resolving last closed PDF for item; falling back to native open", err);
				resolved.push(item);
			}
		}

		if (pruned) {
			this._scheduleOpenSessionSave();
		}
		return resolved;
	}

	/**
	 * Clean shutdown (app quit, plugin disable, plugin upgrade, or plugin uninstall).
	 * Flushes any pending close batch, clears openSession, sets `cleanShutdown: true`,
	 * and awaits final atomic disk persistence.
	 */
	async shutdown({ isAppShutdown = false } = {}) {
		this._shuttingDown = true;
		if (isAppShutdown) {
			this._appQuitting = true;
		}
		await this.readyPromise;

		// Flush any synchronous close events still waiting for the microtask turn
		this.flushCloseBatch();

		// If the app is shutting down cleanly and any touched open PDFs did not pass through
		// closeAll (defensive safety net), commit those newer than existing lastClosed.
		if (isAppShutdown) {
			const remaining = Array.from(this._knownTabs.values()).filter(
				(e) => e.touched && e.parentCompositeKey && e.attachmentKey
			);
			if (remaining.length) {
				for (const e of remaining) {
					this._pendingCloses.push({
						tabID: e.tabID,
						itemID: e.itemID,
						parentCompositeKey: e.parentCompositeKey,
						attachmentKey: e.attachmentKey,
						touched: true,
						lastActiveAt: e.lastActiveAt,
						isBulkUnload: true,
					});
				}
				this.flushCloseBatch();
			}
		}

		this._knownTabs.clear();
		this._unloadingTabs.clear();
		this._state.openSession = {};
		this._state.cleanShutdown = true;

		await this._persistence.flushNow(() => this._snapshotState());
	}

	_toPersistedOpenEntry(entry) {
		return {
			parentCompositeKey: entry.parentCompositeKey,
			attachmentKey: entry.attachmentKey,
			itemID: entry.itemID,
			windowID: entry.windowID,
			lastActiveAt: entry.lastActiveAt,
		};
	}

	_scheduleOpenSessionSave() {
		if (this._shuttingDown) {
			return;
		}
		this._persistence.scheduleSave(
			() => this._snapshotState(),
			this._openSessionDebounceMs
		);
	}

	_snapshotState() {
		return {
			version: STATE_VERSION,
			cleanShutdown: this._state.cleanShutdown,
			lastClosed: { ...this._state.lastClosed },
			openSession: { ...this._state.openSession },
		};
	}

	_findBestKnownTabForItemID(itemID) {
		let best = null;
		let bestScore = -1;
		for (const entry of this._knownTabs.values()) {
			if (entry.itemID !== itemID || entry.handledByFileClose) {
				continue;
			}
			// Score priority:
			// 1. Tab already removed from Zotero_Tabs._tabs (the exact tab closing right now)
			// 2. Tab marked as unloading in onMainWindowUnload
			// 3. Most recently active
			let score = 0;
			if (
				typeof this._host.isTabStillOpen === "function" &&
				!this._host.isTabStillOpen(entry.tabID)
			) {
				score += 4;
			}
			if (this._unloadingTabs.has(entry.tabID)) {
				score += 2;
			}
			if (!best || score > bestScore || (score === bestScore && entry.lastActiveAt >= best.lastActiveAt)) {
				best = entry;
				bestScore = score;
			}
		}
		return best;
	}

	_hasKnownTabForItemID(itemID) {
		for (const entry of this._knownTabs.values()) {
			if (entry.itemID === itemID) {
				return true;
			}
		}
		return false;
	}

	_isValidChildPdfOfParent(attachment, parentItem) {
		if (!attachment || !parentItem) {
			return false;
		}
		if (attachment.deleted) {
			return false;
		}
		if (typeof attachment.isPDFAttachment !== "function" || !attachment.isPDFAttachment()) {
			return false;
		}
		if (this._host.isLinkedURLAttachment && this._host.isLinkedURLAttachment(attachment)) {
			return false;
		}
		return attachment.parentItemID === parentItem.id;
	}

	_extractPdfInfo(attachment) {
		if (!attachment || attachment.deleted) {
			return null;
		}
		if (typeof attachment.isPDFAttachment !== "function" || !attachment.isPDFAttachment()) {
			return null;
		}
		if (this._host.isLinkedURLAttachment && this._host.isLinkedURLAttachment(attachment)) {
			return null;
		}
		if (!attachment.parentItemID) {
			return null;
		}
		const parentItem = attachment.parentItem || this._host.getItemSync(attachment.parentItemID);
		if (!parentItem || parentItem.deleted) {
			return null;
		}
		if (typeof parentItem.isRegularItem !== "function" || !parentItem.isRegularItem()) {
			return null;
		}
		return {
			parentCompositeKey: makeCompositeKey(parentItem.libraryID, parentItem.key),
			attachmentKey: attachment.key,
		};
	}

	_resolvePdfInfoByItemIDSync(itemID) {
		const attachment = this._host.getItemSync(itemID);
		return this._extractPdfInfo(attachment);
	}

	async _resolvePdfInfoByItemID(itemID) {
		let attachment = this._host.getItemSync(itemID);
		if (!attachment && this._host.getItemAsync) {
			attachment = await this._host.getItemAsync(itemID);
		}
		return this._extractPdfInfo(attachment);
	}

	_isAttachmentStillValidSync(itemID) {
		const attachment = this._host.getItemSync(itemID);
		if (!attachment) {
			// If item is gone from DB (e.g. permanently deleted), do not record it
			return false;
		}
		return Boolean(this._extractPdfInfo(attachment));
	}
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		STATE_VERSION,
		DEFAULT_OPEN_SESSION_DEBOUNCE_MS,
		makeCompositeKey,
		createEmptyState,
		sanitizeLoadedState,
		SerializedStatePersistence,
		LastClosedPdfController,
	};
}
