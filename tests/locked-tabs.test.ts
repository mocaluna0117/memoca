import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { copyQuickBody, imageUrls, quickKey } from "@/lib/quick/body";
import { newTabId } from "@/lib/quick/draft";
import {
  discardLockedTab,
  moveLockedTab,
  retireLockedTabs,
  tabQuestion,
} from "@/lib/quick/locked-tabs";
import { makeTabNote, readSaved, writeSaved } from "@/lib/quick/tabs";
import { rememberWrittenHere } from "@/lib/quick/written-here";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { createNote, setNoteTrashed } from "@/lib/sync/mutations";
import { FRAGMENT, extractText } from "@/lib/sync/ydoc";
import { lockNote } from "@/lib/vault/actions";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A quick note's tab is a note of its own, synced unencrypted, and a tab
 * saved stays as it is. Once the note saved from it is locked, the tab must
 * not keep the same words on the server: it is deleted for good, what was
 * written in it after the save first added to the end of the locked note.
 */

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await setMeta(META.userKey, "user-1");
  await seedInbox();
});

afterEach(() => {
  vault.lock();
  vi.restoreAllMocks();
});

/** A while later: a tab written in just now is left alone (see QUIET_MS). */
const later = () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000);
};

function typeParagraph(doc: Y.Doc, text: string) {
  doc.transact(() => {
    const fragment = doc.getXmlFragment(FRAGMENT);
    let group = fragment.get(0) as Y.XmlElement | undefined;
    if (!group) {
      group = new Y.XmlElement("blockGroup");
      fragment.insert(0, [group]);
    }
    const container = new Y.XmlElement("blockContainer");
    container.setAttribute("id", `b${group.length}`);
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText(text)]);
    container.insert(0, [para]);
    group.insert(group.length, [container]);
  });
}

/** As the server would have it: every update of the note sent and stored. */
async function sent(noteId: string, seq: number) {
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  await db().notes.update(noteId, { lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
}

/** A tab written in and saved as a note (as quick-capture's save does), that note then locked. */
async function savedThenLocked(server: ReturnType<typeof fakeConvex>, text: string) {
  const tabId = newTabId();
  await makeTabNote(tabId);
  const tab = await acquireDoc(tabId);
  typeParagraph(tab, text);
  const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
  const note = await acquireDoc(noteId);
  copyQuickBody(tab, note, []);
  await releaseDoc(noteId);
  writeSaved(tab, {
    noteId,
    text: extractText(tab),
    key: quickKey(tab),
    folderId: null,
    images: imageUrls(tab),
  });
  await flushDoc(tabId);
  await sent(noteId, 1);
  await sent(tabId, 2);
  await db().outbox.clear();
  expect((await lockNote(server.client, noteId)).status).toBe("ok");
  return { tabId, noteId, tab };
}

const server = () =>
  fakeConvex({
    "vault:lockNote": () => ({ status: "ok" }),
    "trash:purge": () => ({ freed: 0, complete: true }),
  });

test("a tab whose saved note is locked is deleted for good", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId } = await savedThenLocked(convex, "検査結果");
  await releaseDoc(tabId);

  later();
  expect(await retireLockedTabs(convex.client)).toBe(1);
  expect(convex.callsTo("trash:purge").map((call) => call.args.noteIds)).toEqual([[tabId]]);
  expect((await db().notes.get(tabId))!.deletedAt).not.toBeNull();
});

test("what was written in the tab after the save goes to the end of the locked note first, each block its own", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  typeParagraph(tab, "あとで書き足した行");
  // As the quick window keeps it, written here.
  await rememberWrittenHere(tabId, quickKey(tab), noteId);
  await flushDoc(tabId);
  await releaseDoc(tabId);

  later();
  expect(await retireLockedTabs(convex.client)).toBe(1);
  const text = await withDetachedDoc(noteId, (doc) => extractText(doc));
  expect(text.indexOf("検査結果")).toBeLessThan(text.lastIndexOf("あとで書き足した行"));
  const ids = await withDetachedDoc(noteId, (doc) => {
    const found: string[] = [];
    const walk = (node: Y.XmlElement | Y.XmlFragment) => {
      for (const child of node.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        if (child.nodeName === "blockContainer") found.push(String(child.getAttribute("id")));
        walk(child);
      }
    };
    walk(doc.getXmlFragment(FRAGMENT));
    return found;
  });
  expect(new Set(ids).size).toBe(ids.length);
  // What was added is written encrypted, as anything in a locked note is.
  const updates = await db().updates.where("noteId").equals(noteId).toArray();
  expect(
    updates.filter((update) => update.pushed === 0).every((update) => update.iv !== undefined),
  ).toBe(true);
  expect(convex.callsTo("trash:purge").map((call) => call.args.noteIds)).toEqual([[tabId]]);
});

test("a tab closed (its note in the trash), something written in it since the save: deleted for good, none of it added to the locked note", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  typeParagraph(tab, "捨てた行");
  await rememberWrittenHere(tabId, quickKey(tab), noteId);
  await flushDoc(tabId);
  await releaseDoc(tabId);
  // Closed, and what was in it thrown away (or put into another tab).
  await setNoteTrashed(tabId, true);

  later();
  expect(await retireLockedTabs(convex.client)).toBe(1);
  const text = await withDetachedDoc(noteId, (doc) => extractText(doc));
  expect(text).toContain("検査結果");
  expect(text).not.toContain("捨てた行");
  expect(convex.callsTo("trash:purge").map((call) => call.args.noteIds)).toEqual([[tabId]]);
});

test("a tab not as it was last written in here is not added to the locked note, nor deleted: it is left for the device that wrote it", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  await rememberWrittenHere(tabId, quickKey(tab), noteId);
  // Then written in elsewhere (or by whoever can write to the server).
  typeParagraph(tab, "ほかで書かれた行");
  await flushDoc(tabId);
  await releaseDoc(tabId);

  later();
  expect(await retireLockedTabs(convex.client)).toBe(0);
  expect(await withDetachedDoc(noteId, (doc) => extractText(doc))).toBe("検査結果");
  expect(convex.callsTo("trash:purge")).toHaveLength(0);
  expect((await db().notes.get(tabId))!.deletedAt).toBeNull();
});

test("nor into a note other than the one it was saved to as it was written here", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  const other = await savedThenLocked(convex, "別のメモ");
  await releaseDoc(other.tabId);
  typeParagraph(tab, "あとで書き足した行");
  await rememberWrittenHere(tabId, quickKey(tab), noteId);
  // The tab now says it was saved to another locked note.
  writeSaved(tab, { ...readSaved(tab)!, noteId: other.noteId });
  await flushDoc(tabId);
  await releaseDoc(tabId);

  later();
  await retireLockedTabs(convex.client);
  expect(await withDetachedDoc(other.noteId, (doc) => extractText(doc))).toBe("別のメモ");
  expect(await withDetachedDoc(noteId, (doc) => extractText(doc))).toBe("検査結果");
  expect((await db().notes.get(tabId))!.deletedAt).toBeNull();
});

test("with the vault closed, a tab with something not saved in it is left for when it opens", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, tab } = await savedThenLocked(convex, "検査結果");
  typeParagraph(tab, "あとで書き足した行");
  await flushDoc(tabId);
  await releaseDoc(tabId);
  vault.lock();

  later();
  expect(await retireLockedTabs(convex.client)).toBe(0);
  expect(convex.callsTo("trash:purge")).toHaveLength(0);
  expect((await db().notes.get(tabId))!.deletedAt).toBeNull();
  expect(await withDetachedDoc(tabId, (doc) => readSaved(doc)?.text)).toBe("検査結果");
});

test("a tab whose saved note is not locked stays", async () => {
  const convex = server();
  const tabId = newTabId();
  await makeTabNote(tabId);
  const tab = await acquireDoc(tabId);
  typeParagraph(tab, "買い物");
  const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
  writeSaved(tab, { noteId, text: "買い物", folderId: null, images: [] });
  await flushDoc(tabId);
  await releaseDoc(tabId);

  expect(await retireLockedTabs(convex.client)).toBe(0);
  expect(convex.callsTo("trash:purge")).toHaveLength(0);
});

test("a tab written in a moment ago is left alone, as is every tab with no network", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId } = await savedThenLocked(convex, "検査結果");
  await releaseDoc(tabId);

  // The quick window may still hold what was typed last.
  expect(await retireLockedTabs(convex.client)).toBe(0);
  later();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(await retireLockedTabs(convex.client)).toBe(0);
  expect(convex.callsTo("trash:purge")).toHaveLength(0);
});

test("a tab added to elsewhere is asked about, and moved only as it was shown, into the locked note", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  // Added on another device (or by the server): not as this device left it.
  typeParagraph(tab, "ほかの端末で足した行");
  await flushDoc(tabId);

  later();
  // Left by the repair pass.
  expect(await retireLockedTabs(convex.client)).toBe(0);
  const question = await tabQuestion(tabId, tab);
  expect(question).toEqual({ tabId, noteId, key: quickKey(tab) });

  // Changed after it was shown: not moved.
  typeParagraph(tab, "見せたあとに届いた行");
  expect(await moveLockedTab(convex.client, question!)).toBe("changed");
  expect(await withDetachedDoc(noteId, (doc) => extractText(doc))).toBe("検査結果");

  // Asked again, and moved: the tab, all of it as shown, at the end of the
  // locked note (what was saved of it there twice), the tab deleted.
  const again = (await tabQuestion(tabId, tab))!;
  expect(await moveLockedTab(convex.client, again)).toBe("done");
  expect(await withDetachedDoc(noteId, (doc) => extractText(doc))).toBe(
    "検査結果\n検査結果\nほかの端末で足した行\n見せたあとに届いた行",
  );
  expect(convex.callsTo("trash:purge").map((call) => call.args.noteIds)).toEqual([[tabId]]);
  await releaseDoc(tabId);
});

test("a tab asked about can be thrown away, nothing added to the locked note; with the vault closed it cannot be moved", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  typeParagraph(tab, "ほかの端末で足した行");
  await flushDoc(tabId);
  const question = (await tabQuestion(tabId, tab))!;

  vault.lock();
  expect(await moveLockedTab(convex.client, question)).toBe("vaultClosed");
  expect(await discardLockedTab(convex.client, question)).toBe("done");
  expect(convex.callsTo("trash:purge").map((call) => call.args.noteIds)).toEqual([[tabId]]);
  expect((await db().notes.get(noteId))!.locked).toBe(true);
  await releaseDoc(tabId);
});

test("no tab is asked about while it is as this device left it, saved, or saved to a note not locked", async () => {
  const convex = server();
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const { tabId, noteId, tab } = await savedThenLocked(convex, "検査結果");
  // Saved as it is.
  expect(await tabQuestion(tabId, tab)).toBeNull();
  // Written here: the repair pass adds it by itself.
  typeParagraph(tab, "この端末で書いた行");
  await rememberWrittenHere(tabId, quickKey(tab), noteId);
  expect(await tabQuestion(tabId, tab)).toBeNull();
  await releaseDoc(tabId);

  const other = newTabId();
  await makeTabNote(other);
  const plain = await acquireDoc(other);
  typeParagraph(plain, "まだ保存していない");
  expect(await tabQuestion(other, plain)).toBeNull();
  await releaseDoc(other);
});
