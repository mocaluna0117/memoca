import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { applyBatch } from "@/lib/sync/apply";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { SyncEngine } from "@/lib/sync/engine";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT, extractText } from "@/lib/sync/ydoc";
import { fakeConvex } from "./helpers/fake-convex";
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

/**
 * A locked note's wrapped key put back whole: updated in place, the test
 * database gives a row's ArrayBuffers back as objects.
 */
async function keepKey(
  noteId: string,
  wrappedKey: { ct: ArrayBuffer; iv: ArrayBuffer } | undefined,
) {
  await db().notes.put({ ...(await db().notes.get(noteId))!, wrappedKey });
}

test("an unsealed part a pull brings is not part of a locked note, whatever epoch it says", async () => {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId });
  const { wrappedKey } = (await db().notes.get(noteId))!;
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

  await keepKey(noteId, wrappedKey);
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

const text = (noteId: string) => withDetachedDoc(noteId, (d) => extractText(d));

const unsealedUpdate = (noteId: string, seq: number, keyEpoch: number, line: string) => {
  const other = new Y.Doc();
  paragraphs(other, line);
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

const pulled = (over: { notes?: unknown[]; updates?: unknown[] }) =>
  applyBatch({
    headSeq: 9,
    cursor: 9,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [],
    updates: [],
    snapshots: [],
    attachments: [],
    ...over,
  } as never);

/** A note with a line in it, synced as seq 1: locked (in a locked folder) or not. */
async function noteWithLine(locked: boolean): Promise<string> {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const folderId = locked ? await createFolder({ parentId: null, name: "金庫" }) : null;
  if (folderId) await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId, title: locked ? undefined : "口座" });
  const doc = await acquireDoc(noteId);
  paragraphs(doc, "振込先: 1234567");
  await flushDoc(noteId);
  await releaseDoc(noteId);
  const [own] = await db().updates.where("noteId").equals(noteId).toArray();
  await db().updates.put({ ...own!, seq: 1, pushed: 1 });
  // Put whole: updated in place, the test database gives a locked note's
  // wrapped key back as an object.
  await db().notes.put({ ...(await db().notes.get(noteId))!, lastUpdateSeq: 1, seq: 1 });
  await db().bodies.update(noteId, { throughSeq: 1 });
  await db().outbox.clear();
  return noteId;
}

test("locked elsewhere: what this device held is read until the sealed body comes, nothing the pull brings with it", async () => {
  const noteId = await noteWithLine(false);
  const note = (await db().notes.get(noteId))!;
  const { wrapped } = await vault.createNoteKey(noteId, note.keyEpoch + 1);
  await pulled({
    notes: [
      {
        ...note,
        locked: true,
        keyEpoch: note.keyEpoch + 1,
        wrappedKey: wrapped,
        title: null,
        ts: { ...note.ts, lock: { t: Date.now(), d: "elsewhere" } },
        snapshotSeq: 2,
        lastUpdateSeq: 3,
        seq: 3,
      },
    ],
    // Said to be of the epoch before the lock, as what it held is.
    updates: [unsealedUpdate(noteId, 3, note.keyEpoch, "差し込み")],
  });
  expect((await db().notes.get(noteId))!.locked).toBe(true);
  // The wrapped key as the pull stored it, put back whole: fake-indexeddb
  // under jsdom turns an ArrayBuffer written by a Dexie update into an object.
  await db().notes.put({ ...(await db().notes.get(noteId))!, wrappedKey: wrapped });
  expect(await text(noteId)).toBe("振込先: 1234567");
});

test("a locked note said to have moved to a later epoch is not read as awaiting its sealed body", async () => {
  const noteId = await noteWithLine(true);
  const note = (await db().notes.get(noteId))!;
  await pulled({
    notes: [
      { ...note, keyEpoch: note.keyEpoch + 1, wrappedKey: undefined, seq: 3, lastUpdateSeq: 3 },
    ],
    updates: [unsealedUpdate(noteId, 3, note.keyEpoch, "差し込み")],
  });
  expect(await text(noteId)).not.toContain("差し込み");
});

test("a body under an older key than a locked note's is not taken: its sealed parts stay", async () => {
  const noteId = await noteWithLine(true);
  const note = (await db().notes.get(noteId))!;
  const forged = new Y.Doc();
  paragraphs(forged, "差し込み");
  const server = fakeConvex({
    "notes:getBodies": () => ({
      truncated: false,
      bodies: [
        {
          noteId,
          keyEpoch: note.keyEpoch - 1,
          snapshot: { payload: toArrayBuffer(Y.encodeStateAsUpdate(forged)), coversThroughSeq: 2 },
          updates: [],
        },
      ],
    }),
  });
  const sealedParts = () =>
    db()
      .updates.where("noteId")
      .equals(noteId)
      .filter((u) => !!u.iv)
      .count();
  const sealedBefore = await sealedParts();
  const engine = new SyncEngine(server.client);
  (engine as unknown as { stopped: boolean }).stopped = false;
  await engine.fetchBodies([noteId]);
  expect(server.callsTo("notes:getBodies")).toHaveLength(1);
  expect(await db().snapshots.get(noteId)).toBeUndefined();
  expect(sealedBefore).toBeGreaterThan(0);
  expect(await sealedParts()).toBe(sealedBefore);
  expect((await db().bodies.get(noteId))!.keyEpoch).toBe(note.keyEpoch);
  expect(await text(noteId)).toBe("振込先: 1234567");
});

test("this device's own update, echoed as of another epoch, leaves the key its body is under", async () => {
  const noteId = await noteWithLine(true);
  const note = (await db().notes.get(noteId))!;
  const [own] = await db().updates.where("noteId").equals(noteId).toArray();
  await pulled({
    updates: [
      { noteId, opId: own!.opId, deviceId: "this", keyEpoch: note.keyEpoch - 1, seq: 1, at: 0 },
      unsealedUpdate(noteId, 2, note.keyEpoch - 1, "差し込み"),
    ],
  });
  expect((await db().bodies.get(noteId))!.keyEpoch).toBe(note.keyEpoch);
  await keepKey(noteId, note.wrappedKey);
  expect(await text(noteId)).toBe("振込先: 1234567");
});

test("a row with an earlier epoch than this device holds leaves the note's lock as it is", async () => {
  const noteId = await noteWithLine(true);
  const note = (await db().notes.get(noteId))!;
  // Said to be unlocked, under an earlier epoch and with a later stamp: a
  // row from before a lock done here, arriving after it, or one turned back.
  await pulled({
    notes: [
      {
        ...note,
        locked: false,
        keyEpoch: 0,
        wrappedKey: undefined,
        title: "差し込み",
        ts: { ...note.ts, lock: { t: note.ts.lock.t + 60_000, d: "elsewhere" } },
        seq: 3,
      },
    ],
  });
  const after = (await db().notes.get(noteId))!;
  expect(after.locked).toBe(true);
  expect(after.keyEpoch).toBe(note.keyEpoch);
  expect(after.wrappedKey).toEqual(note.wrappedKey);
  expect(await text(noteId)).toBe("振込先: 1234567");
});
