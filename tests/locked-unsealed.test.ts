import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { applyBatch } from "@/lib/sync/apply";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT, extractText } from "@/lib/sync/ydoc";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A locked note's content is all sealed with its key. A part without one,
 * brought by a pull, is not part of it: the server, which holds no key,
 * could have written it. Only what was typed here and not sent yet, and
 * what this device held before a lock elsewhere until the sealed body comes,
 * are read unsealed.
 */

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
});

afterEach(() => {
  vault.lock();
  vi.restoreAllMocks();
});

function paragraphs(doc: Y.Doc, text: string) {
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText(text)]);
    container.insert(0, [para]);
    group.insert(0, [container]);
  });
}

test("an unsealed part a pull brings is not part of a locked note, whatever epoch it says", async () => {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId });
  const doc = await acquireDoc(noteId);
  paragraphs(doc, "振込先: 1234567");
  await flushDoc(noteId);
  await releaseDoc(noteId);

  const note = (await db().notes.get(noteId))!;
  const unsealed = (seq: number, keyEpoch: number) => {
    const other = new Y.Doc();
    paragraphs(other, `差し込み ${seq}`);
    return {
      noteId,
      opId: `unsealed-${seq}`,
      deviceId: "elsewhere",
      keyEpoch,
      payload: toArrayBuffer(Y.encodeStateAsUpdate(other)),
      seq,
      at: Date.now(),
    };
  };
  await applyBatch({
    headSeq: 6,
    cursor: 6,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [],
    updates: [unsealed(5, note.keyEpoch), unsealed(6, note.keyEpoch - 1)],
    snapshots: [],
    attachments: [],
  } as never);

  const shown = await withDetachedDoc(noteId, (d) => extractText(d));
  expect(shown).toContain("振込先: 1234567");
  expect(shown).not.toContain("差し込み");
});

test("what was typed here while the note was being locked is still read, until it goes sealed", async () => {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId });
  const note = (await db().notes.get(noteId))!;
  // As the lock leaves it: unsealed, under the epoch the note has left, not sent.
  const typed = new Y.Doc();
  paragraphs(typed, "ロック中に書いた行");
  await db().updates.add({
    noteId,
    seq: null,
    opId: "typed",
    keyEpoch: note.keyEpoch - 1,
    data: Y.encodeStateAsUpdate(typed),
    pushed: 0,
    createdAt: Date.now(),
  });
  expect(await withDetachedDoc(noteId, (d) => extractText(d))).toContain("ロック中に書いた行");
});
