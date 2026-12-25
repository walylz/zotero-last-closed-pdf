import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const unpackedDir = path.join(rootDir, "dist", "unpacked");
const xpiPath = path.join(rootDir, "dist", "zotero-last-closed-pdf.xpi");

function createZoteroSandbox(sharedFiles) {
	const notifierObservers = new Map();
	let nextObserverId = 1;
	const obsListeners = new Map();

	const itemsById = new Map();
	const itemsByLibKey = new Map();

	const parent = {
		id: 100,
		libraryID: 1,
		key: "PAPER001",
		deleted: false,
		isRegularItem: () => true,
		isPDFAttachment: () => false,
	};
	const origPdf = {
		id: 101,
		libraryID: 1,
		key: "ORIG0001",
		parentItemID: 100,
		parentItem: parent,
		deleted: false,
		attachmentLinkMode: 0,
		isRegularItem: () => false,
		isPDFAttachment: () => true,
	};
	const transPdf = {
		id: 102,
		libraryID: 1,
		key: "TRAN0001",
		parentItemID: 100,
		parentItem: parent,
		deleted: false,
		attachmentLinkMode: 0,
		isRegularItem: () => false,
		isPDFAttachment: () => true,
	};

	for (const it of [parent, origPdf, transPdf]) {
		itemsById.set(it.id, it);
		itemsByLibKey.set(`${it.libraryID}:${it.key}`, it);
	}

	const viewedItemsLog = [];
	const origViewItems = async function (items) {
		viewedItemsLog.push(items);
		return items;
	};

	const mainWin = {
		Array,
		ZoteroPane: {
			viewItems: origViewItems,
		},
		Zotero_Tabs: {
			_windowID: "win-main-1",
			selectedID: "zotero-pane",
			_tabs: [{ id: "zotero-pane", type: "library", data: {} }],
		},
	};

	const Zotero = {
		Profile: { dir: "/mock/profile" },
		DataDirectory: { dir: "/mock/data" },
		Attachments: { LINK_MODE_LINKED_URL: 3 },
		Items: {
			get: (id) => itemsById.get(id) || null,
			getAsync: async (id) => itemsById.get(id) || null,
			getByLibraryAndKey: (libID, key) => itemsByLibKey.get(`${libID}:${key}`) || null,
			getByLibraryAndKeyAsync: async (libID, key) => itemsByLibKey.get(`${libID}:${key}`) || null,
		},
		Notifier: {
			registerObserver(ref, types, idPrefix) {
				const id = `${idPrefix}-${nextObserverId++}`;
				notifierObservers.set(id, { ref, types });
				return id;
			},
			unregisterObserver(id) {
				notifierObservers.delete(id);
			},
			async trigger(event, type, ids, extraData) {
				for (const obs of notifierObservers.values()) {
					if (obs.types.includes(type)) {
						await Promise.resolve(obs.ref.notify(event, type, ids, extraData));
					}
				}
			},
		},
		getMainWindows: () => [mainWin],
		debug: () => {},
		logError: (err) => {
			throw err;
		},
	};

	const IOUtils = {
		async exists(p) {
			return sharedFiles.has(p);
		},
		async readUTF8(p) {
			if (!sharedFiles.has(p)) {
				throw new Error(`NotFound: ${p}`);
			}
			return sharedFiles.get(p);
		},
		async writeUTF8(p, content, opts) {
			assert.ok(opts && typeof opts.tmpPath === "string", "writes should use atomic tmpPath");
			sharedFiles.set(p, content);
		},
	};

	const PathUtils = {
		join: (...parts) => parts.join("/"),
	};

	const Services = {
		obs: {
			addObserver(obs, topic) {
				obsListeners.set(topic, obs);
			},
			removeObserver(obs, topic) {
				if (obsListeners.get(topic) === obs) {
					obsListeners.delete(topic);
				}
			},
		},
	};

	const sandbox = vm.createContext({
		Zotero,
		IOUtils,
		PathUtils,
		Services,
		APP_STARTUP: 1,
		APP_SHUTDOWN: 2,
		ADDON_ENABLE: 3,
		ADDON_DISABLE: 4,
		setTimeout,
		clearTimeout,
	});

	const code = fs.readFileSync(path.join(unpackedDir, "bootstrap.js"), "utf8");
	vm.runInContext(code, sandbox, { filename: "bootstrap.js" });

	return {
		sandbox,
		Zotero,
		mainWin,
		origViewItems,
		viewedItemsLog,
		notifierObservers,
		obsListeners,
		parent,
		origPdf,
		transPdf,
	};
}

test("bundled bootstrap.js runs cleanly in simulated Zotero 10/11 sandbox with crash recovery & clean teardown", async () => {
	assert.ok(fs.existsSync(path.join(unpackedDir, "bootstrap.js")), "dist/unpacked/bootstrap.js must exist");

	const sharedFiles = new Map();
	const env1 = createZoteroSandbox(sharedFiles);

	// 1. Hot-install startup patches already-open mainWin
	await env1.sandbox.startup({}, env1.sandbox.ADDON_ENABLE);
	assert.notEqual(env1.mainWin.ZoteroPane.viewItems, env1.origViewItems);

	// Double-click parent -> no history yet -> passes parent unchanged
	await env1.mainWin.ZoteroPane.viewItems([env1.parent]);
	assert.deepEqual(env1.viewedItemsLog.at(-1), [env1.parent]);

	// 2. Open translated PDF, then close it
	env1.mainWin.Zotero_Tabs._tabs.push({ id: "tab-trans", type: "reader", data: { itemID: env1.transPdf.id } });
	await env1.Zotero.Notifier.trigger("add", "tab", ["tab-trans"], {
		"tab-trans": { type: "reader", itemID: env1.transPdf.id, windowID: "win-main-1" },
	});
	// Remove from _tabs before close trigger (matching Zotero tabs.js:1173)
	env1.mainWin.Zotero_Tabs._tabs = env1.mainWin.Zotero_Tabs._tabs.filter((t) => t.id !== "tab-trans");
	await env1.Zotero.Notifier.trigger("close", "file", [env1.transPdf.id]);
	await env1.Zotero.Notifier.trigger("close", "tab", ["tab-trans"]);
	await new Promise((r) => setTimeout(r, 40));

	// Double-click parent -> resolves to translated PDF!
	await env1.mainWin.ZoteroPane.viewItems([env1.parent]);
	assert.deepEqual(env1.viewedItemsLog.at(-1), [env1.transPdf]);

	// 3. Open origPdf and wait for openSession debounce (>250ms), then SIMULATE CRASH (no shutdown!)
	env1.mainWin.Zotero_Tabs._tabs.push({ id: "tab-orig", type: "reader", data: { itemID: env1.origPdf.id } });
	await env1.Zotero.Notifier.trigger("add", "tab", ["tab-orig"], {
		"tab-orig": { type: "reader", itemID: env1.origPdf.id, windowID: "win-main-1" },
	});
	await new Promise((r) => setTimeout(r, 320));

	// Still running (not closed yet) -> double-click parent still opens transPdf!
	await env1.mainWin.ZoteroPane.viewItems([env1.parent]);
	assert.deepEqual(env1.viewedItemsLog.at(-1), [env1.transPdf]);

	// 4. Restart in fresh sandbox after crash -> crash recovery promotes origPdf!
	const env2 = createZoteroSandbox(sharedFiles);
	await env2.sandbox.startup({}, env2.sandbox.APP_STARTUP);
	await env2.mainWin.ZoteroPane.viewItems([env2.parent]);
	assert.deepEqual(env2.viewedItemsLog.at(-1), [env2.origPdf]);

	// 5. Disable plugin cleanly -> restores ZoteroPane.viewItems and removes all observers
	await env2.sandbox.shutdown({}, env2.sandbox.ADDON_DISABLE);
	assert.equal(env2.mainWin.ZoteroPane.viewItems, env2.origViewItems);
	assert.equal(env2.notifierObservers.size, 0);
	assert.equal(env2.obsListeners.size, 0);

	const persisted = JSON.parse(sharedFiles.get("/mock/profile/last-closed-pdf.json"));
	assert.equal(persisted.cleanShutdown, true);
	assert.deepEqual(persisted.openSession, {});
	assert.equal(persisted.lastClosed["1:PAPER001"].attachmentKey, "ORIG0001");
});

test("packaged .xpi has valid ZIP structure with POSIX forward-slash entries and Zotero 7-11 manifest", () => {
	assert.ok(fs.existsSync(xpiPath), "dist/zotero-last-closed-pdf.xpi must exist");
	const buf = fs.readFileSync(xpiPath);

	// Parse central directory entries directly to verify POSIX forward slashes and expected files
	const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	assert.ok(eocdPos >= 0, "EOCD signature not found in XPI");
	const totalEntries = buf.readUInt16LE(eocdPos + 10);
	const cdOffset = buf.readUInt32LE(eocdPos + 16);

	const entryNames = [];
	let cursor = cdOffset;
	for (let i = 0; i < totalEntries; i++) {
		assert.equal(buf.readUInt32LE(cursor), 0x02014b50, "Central directory header signature mismatch");
		const nameLen = buf.readUInt16LE(cursor + 28);
		const extraLen = buf.readUInt16LE(cursor + 30);
		const commentLen = buf.readUInt16LE(cursor + 32);
		const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
		assert.ok(!name.includes("\\"), `XPI entry must not contain backslash: ${name}`);
		entryNames.push(name);
		cursor += 46 + nameLen + extraLen + commentLen;
	}

	assert.deepEqual(entryNames.sort(), [
		"bootstrap.js",
		"icons/icon-48.png",
		"icons/icon-96.png",
		"manifest.json",
	]);

	const manifest = JSON.parse(fs.readFileSync(path.join(unpackedDir, "manifest.json"), "utf8"));
	assert.equal(manifest.manifest_version, 2);
	assert.ok(manifest.applications?.zotero?.id, "applications.zotero.id is required by Zotero 10");
	assert.ok(
		typeof manifest.applications?.zotero?.update_url === "string" &&
			manifest.applications.zotero.update_url.startsWith("https://"),
		"applications.zotero.update_url is required by Zotero 10 Extension.sys.mjs"
	);
	assert.equal(manifest.applications.zotero.strict_min_version, "7.0");
	assert.equal(manifest.applications.zotero.strict_max_version, "11.*");
});
