import test from "node:test";
import assert from "node:assert/strict";
import core from "../src/core.js";

const { LastClosedPdfController, makeCompositeKey } = core;

function createMockEnv(initialJson = null) {
	let diskContent = initialJson;
	let writeCount = 0;
	let currentTime = 1000;
	const itemsById = new Map();
	const itemsByLibKey = new Map();
	const openTabIds = new Set();

	const storage = {
		async read() {
			return diskContent;
		},
		async write(content) {
			writeCount++;
			diskContent = content;
		},
	};

	function addRegularItem({ id, libraryID = 1, key, deleted = false }) {
		const item = {
			id,
			libraryID,
			key,
			deleted,
			isRegularItem: () => true,
			isPDFAttachment: () => false,
		};
		itemsById.set(id, item);
		itemsByLibKey.set(makeCompositeKey(libraryID, key), item);
		return item;
	}

	function addAttachment({
		id,
		libraryID = 1,
		key,
		parentItem = null,
		isPdf = true,
		deleted = false,
		isLinkedUrl = false,
	}) {
		const att = {
			id,
			libraryID,
			key,
			parentItemID: parentItem ? parentItem.id : null,
			parentItem,
			deleted,
			isLinkedUrl,
			isRegularItem: () => false,
			isPDFAttachment: () => isPdf,
		};
		itemsById.set(id, att);
		itemsByLibKey.set(makeCompositeKey(libraryID, key), att);
		return att;
	}

	const host = {
		getItemSync(id) {
			return itemsById.get(id) || null;
		},
		async getItemAsync(id) {
			return itemsById.get(id) || null;
		},
		async getItemByLibraryAndKey(libraryID, key) {
			return itemsByLibKey.get(makeCompositeKey(libraryID, key)) || null;
		},
		isLinkedURLAttachment(att) {
			return Boolean(att.isLinkedUrl);
		},
		isTabStillOpen(tabID) {
			return openTabIds.has(tabID);
		},
	};

	function createController(debounceMs = 15) {
		return new LastClosedPdfController({
			storage,
			host,
			now: () => (currentTime += 10),
			openSessionDebounceMs: debounceMs,
		});
	}

	return {
		storage,
		host,
		openTabIds,
		addRegularItem,
		addAttachment,
		createController,
		getDisk: () => (diskContent ? JSON.parse(diskContent) : null),
		setDisk: (obj) => {
			diskContent = obj === null ? null : typeof obj === "string" ? obj : JSON.stringify(obj);
		},
		getWriteCount: () => writeCount,
		tick: (ms = 30) => new Promise((r) => setTimeout(r, ms)),
	};
}

test("records PDF strictly on close (not on open) and resolves viewItems to last closed PDF", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const ctrl = env.createController();
	await ctrl.init();

	// Before any close, opening parent falls through unchanged
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [parent]);

	// Open translated PDF (still open, not closed yet)
	env.openTabIds.add("tab-trans");
	await ctrl.onTabAdd("tab-trans", { type: "reader", itemID: transPdf.id, windowID: "w1" });
	await env.tick();

	// Strictly record-on-close: while tab-trans is still open, lastClosed is still empty
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [parent]);
	assert.ok(env.getDisk().openSession["tab-trans"], "openSession should be journaled for crash recovery");
	assert.equal(env.getDisk().cleanShutdown, false);

	// Close translated PDF
	env.openTabIds.delete("tab-trans");
	ctrl.onFileClose([transPdf.id]);
	ctrl.onTabClose(["tab-trans"]);
	await env.tick();

	// Now opening parent resolves to translated PDF
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);
	assert.equal(env.getDisk().openSession["tab-trans"], undefined);

	// Open original PDF, leave it open: should still resolve to last closed (translated PDF)
	env.openTabIds.add("tab-orig");
	await ctrl.onTabAdd("tab-orig", { type: "reader", itemID: origPdf.id, windowID: "w1" });
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);

	// Close original PDF: now lastClosed switches to original PDF
	env.openTabIds.delete("tab-orig");
	ctrl.onFileClose([origPdf.id]);
	ctrl.onTabClose(["tab-orig"]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [origPdf]);
});

test("ignores non-PDF attachments, linked URLs, and standalone PDFs", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent, isPdf: true });
	const snapshot = env.addAttachment({ id: 13, key: "SNAP0001", parentItem: parent, isPdf: false });
	const linkedUrlPdf = env.addAttachment({
		id: 14,
		key: "URLPDF01",
		parentItem: parent,
		isPdf: true,
		isLinkedUrl: true,
	});
	const standalonePdf = env.addAttachment({ id: 15, key: "SOLO0001", parentItem: null, isPdf: true });

	const ctrl = env.createController();
	await ctrl.init();

	// Close translated PDF -> recorded
	ctrl.onFileClose([transPdf.id]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);

	// Close snapshot, linked URL, and standalone PDF -> must not overwrite transPdf
	await ctrl.onTabAdd("tab-snap", { type: "reader", itemID: snapshot.id });
	ctrl.onFileClose([snapshot.id, linkedUrlPdf.id, standalonePdf.id]);
	ctrl.onTabClose(["tab-snap"]);
	await env.tick();

	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);
	assert.equal(Object.keys(ctrl.state.lastClosed).length, 1);
});

test("prunes stale record and falls back natively if recorded PDF is deleted or detached", async () => {
	const env = createMockEnv();
	const parent1 = env.addRegularItem({ id: 1, key: "PARENT01" });
	const parent2 = env.addRegularItem({ id: 2, key: "PARENT02" });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent1 });

	const ctrl = env.createController();
	await ctrl.init();

	ctrl.onFileClose([transPdf.id]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent1]), [transPdf]);

	// Trash the translated PDF
	transPdf.deleted = true;
	assert.deepEqual(await ctrl.resolveItemsForView([parent1]), [parent1]);
	assert.equal(ctrl.state.lastClosed["1:PARENT01"], undefined);

	// Re-record, then move attachment to another parent
	transPdf.deleted = false;
	ctrl.onFileClose([transPdf.id]);
	await env.tick();
	transPdf.parentItemID = parent2.id;
	transPdf.parentItem = parent2;
	assert.deepEqual(await ctrl.resolveItemsForView([parent1]), [parent1]);
});

test("crash recovery promotes actively viewed open PDFs after unexpected termination", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	// Session 1: close origPdf, then open transPdf and CRASH (no shutdown() called!)
	const session1 = env.createController();
	await session1.init();

	session1.onFileClose([origPdf.id]);
	await env.tick();
	assert.deepEqual(await session1.resolveItemsForView([parent]), [origPdf]);

	env.openTabIds.add("tab-trans");
	await session1.onTabAdd("tab-trans", { type: "reader", itemID: transPdf.id, windowID: "w1" });
	await env.tick();
	assert.equal(env.getDisk().cleanShutdown, false);
	// Simulate hard crash: do NOT call session1.shutdown()

	// Session 2 starts after crash
	const session2 = env.createController();
	await session2.init();

	assert.deepEqual(await session2.resolveItemsForView([parent]), [transPdf]);
	assert.deepEqual(session2.state.openSession, {});
});

test("crash recovery picks most recently focused PDF and does not clobber newer manual close", async () => {
	const env = createMockEnv();
	const parentA = env.addRegularItem({ id: 1, key: "PARENTA1" });
	const pdfA1 = env.addAttachment({ id: 11, key: "PDFA0001", parentItem: parentA });
	const pdfA2 = env.addAttachment({ id: 12, key: "PDFA0002", parentItem: parentA });

	const parentB = env.addRegularItem({ id: 2, key: "PARENTB1" });
	const pdfB1 = env.addAttachment({ id: 21, key: "PDFB0001", parentItem: parentB });
	const pdfB2 = env.addAttachment({ id: 22, key: "PDFB0002", parentItem: parentB });

	const session1 = env.createController();
	await session1.init();

	// Parent A: open pdfA1, then open pdfA2, then switch back to pdfA1 -> crash
	env.openTabIds.add("tab-a1");
	env.openTabIds.add("tab-a2");
	await session1.onTabAdd("tab-a1", { type: "reader", itemID: pdfA1.id });
	await session1.onTabAdd("tab-a2", { type: "reader", itemID: pdfA2.id });
	await session1.onTabActivate("tab-a1", { itemID: pdfA1.id, type: "reader" });

	// Parent B: open pdfB1 (stays open in background), open & explicitly close pdfB2 -> crash
	env.openTabIds.add("tab-b1");
	env.openTabIds.add("tab-b2");
	await session1.onTabAdd("tab-b1", { type: "reader", itemID: pdfB1.id });
	await session1.onTabAdd("tab-b2", { type: "reader", itemID: pdfB2.id });
	env.openTabIds.delete("tab-b2");
	session1.onFileClose([pdfB2.id]);
	session1.onTabClose(["tab-b2"]);
	await env.tick();

	// Crash! Start session 2
	const session2 = env.createController();
	await session2.init();

	// Parent A should recover pdfA1 (most recently focused before crash)
	assert.deepEqual(await session2.resolveItemsForView([parentA]), [pdfA1]);
	// Parent B must keep pdfB2 (explicitly closed AFTER pdfB1 was last touched)
	assert.deepEqual(await session2.resolveItemsForView([parentB]), [pdfB2]);
});

test("untouched restored reader-unloaded tab does not clobber lastClosed on crash or quit", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const s1 = env.createController();
	await s1.init();
	s1.onFileClose([transPdf.id]);
	await env.tick();
	await s1.shutdown({ isAppShutdown: true });
	assert.equal(env.getDisk().cleanShutdown, true);

	// Session 2 restores origPdf as unloaded tab (never clicked), then crashes
	const s2 = env.createController();
	await s2.init();
	env.openTabIds.add("tab-restored");
	await s2.onTabAdd("tab-restored", { type: "reader-unloaded", itemID: origPdf.id, windowID: "w1" });
	await env.tick();
	assert.equal(env.getDisk().openSession["tab-restored"], undefined);

	// Crash -> Session 3 must still open transPdf
	const s3 = env.createController();
	await s3.init();
	assert.deepEqual(await s3.resolveItemsForView([parent]), [transPdf]);

	// However, if user EXPLICITLY closes that unloaded tab manually, it SHOULD be recorded
	env.openTabIds.add("tab-restored-2");
	await s3.onTabAdd("tab-restored-2", { type: "reader-unloaded", itemID: origPdf.id, windowID: "w1" });
	env.openTabIds.delete("tab-restored-2");
	s3.onTabClose(["tab-restored-2"]);
	await env.tick();
	assert.deepEqual(await s3.resolveItemsForView([parent]), [origPdf]);
});

test("dragging a PDF tab to another window (adoptIntoWindow) is not falsely recorded as close", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const ctrl = env.createController();
	await ctrl.init();

	// Baseline: transPdf was last closed
	ctrl.onFileClose([transPdf.id]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);

	// User opens origPdf in window 1, then drags tab to window 2
	env.openTabIds.add("tab-win1");
	await ctrl.onTabAdd("tab-win1", { type: "reader", itemID: origPdf.id, windowID: "w1" });

	// adoptIntoWindow adds new tab in window 2, then closes old tab in window 1 WITHOUT onFileClose
	env.openTabIds.add("tab-win2");
	await ctrl.onTabAdd("tab-win2", { type: "reader", itemID: origPdf.id, windowID: "w2" });
	env.openTabIds.delete("tab-win1");
	ctrl.onTabClose(["tab-win1"]);
	await env.tick();

	// origPdf is still open in window 2, so lastClosed MUST remain transPdf
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);
	assert.equal(ctrl.knownTabs.has("tab-win1"), false);
	assert.equal(ctrl.knownTabs.has("tab-win2"), true);
});

test("closing standalone reader window counts as explicit close; main window closeAll respects recency", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const ctrl = env.createController();
	await ctrl.init();

	// Open origPdf in main window (w1) and leave it in background
	env.openTabIds.add("tab-orig");
	await ctrl.onTabAdd("tab-orig", { type: "reader", itemID: origPdf.id, windowID: "w1" });

	// Open transPdf in standalone reader window (w2, no library tab) and close w2
	env.openTabIds.add("tab-trans-win");
	await ctrl.onTabAdd("tab-trans-win", { type: "reader", itemID: transPdf.id, windowID: "w2" });
	ctrl.onMainWindowUnloading({
		windowID: "w2",
		hasLibraryTab: false,
		tabs: [{ tabID: "tab-trans-win", type: "reader", itemID: transPdf.id }],
	});
	env.openTabIds.delete("tab-trans-win");
	ctrl.onFileClose([transPdf.id]);
	ctrl.onTabClose(["tab-trans-win"]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);

	// Now user quits main window (w1, has library tab) which runs closeAll() on stale tab-orig
	ctrl.onMainWindowUnloading({
		windowID: "w1",
		hasLibraryTab: true,
		tabs: [
			{ tabID: "zotero-pane", type: "library" },
			{ tabID: "tab-orig", type: "reader", itemID: origPdf.id },
		],
	});
	env.openTabIds.delete("tab-orig");
	ctrl.onFileClose([origPdf.id]);
	ctrl.onTabClose(["tab-orig"]);
	await ctrl.shutdown({ isAppShutdown: true });

	// Stale background tab-orig must NOT overwrite explicitly closed transPdf
	assert.equal(env.getDisk().cleanShutdown, true);
	assert.equal(env.getDisk().lastClosed["1:PARENT01"].attachmentKey, transPdf.key);
});

test("handles async observer delay between onFileClose and onTabClose without duplicating", async () => {
	const env = createMockEnv();
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const origPdf = env.addAttachment({ id: 11, key: "ORIGPDF1", parentItem: parent });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const ctrl = env.createController();
	await ctrl.init();

	env.openTabIds.add("tab-orig");
	env.openTabIds.add("tab-trans");
	await ctrl.onTabAdd("tab-orig", { type: "reader", itemID: origPdf.id });
	await ctrl.onTabAdd("tab-trans", { type: "reader", itemID: transPdf.id });

	// Close origPdf; simulate Zotero.Notifier awaiting several observers between file/close and tab/close
	env.openTabIds.delete("tab-orig");
	ctrl.onFileClose([origPdf.id]);
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	ctrl.onTabClose(["tab-orig"]);
	await env.tick();

	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [origPdf]);

	// Now close transPdf
	env.openTabIds.delete("tab-trans");
	ctrl.onFileClose([transPdf.id]);
	await Promise.resolve();
	ctrl.onTabClose(["tab-trans"]);
	await env.tick();

	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);
});

test("isolates multiple libraries and preserves mixed viewItems order", async () => {
	const env = createMockEnv();
	const personalParent = env.addRegularItem({ id: 1, libraryID: 1, key: "SAMEKEY1" });
	const personalTrans = env.addAttachment({ id: 11, libraryID: 1, key: "PERSTRAN", parentItem: personalParent });
	const groupParent = env.addRegularItem({ id: 2, libraryID: 2, key: "SAMEKEY1" });
	const groupTrans = env.addAttachment({ id: 21, libraryID: 2, key: "GRPTRAN1", parentItem: groupParent });
	const untouchedParent = env.addRegularItem({ id: 3, libraryID: 1, key: "NOHIST01" });
	const noteItem = { id: 99, libraryID: 1, key: "NOTE0001", isRegularItem: () => false };

	const ctrl = env.createController();
	await ctrl.init();

	ctrl.onFileClose([personalTrans.id]);
	ctrl.onFileClose([groupTrans.id]);
	await env.tick();

	const resolved = await ctrl.resolveItemsForView([
		personalParent,
		noteItem,
		groupParent,
		untouchedParent,
	]);
	assert.deepEqual(resolved, [personalTrans, noteItem, groupTrans, untouchedParent]);
});

test("recovers gracefully from corrupted JSON on disk", async () => {
	const env = createMockEnv("{corrupted json!!!");
	const parent = env.addRegularItem({ id: 1, key: "PARENT01" });
	const transPdf = env.addAttachment({ id: 12, key: "TRANPDF1", parentItem: parent });

	const ctrl = env.createController();
	await ctrl.init();

	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [parent]);
	ctrl.onFileClose([transPdf.id]);
	await env.tick();
	assert.deepEqual(await ctrl.resolveItemsForView([parent]), [transPdf]);
	assert.equal(env.getDisk().lastClosed["1:PARENT01"].attachmentKey, transPdf.key);
});
