import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { prepareVault, unlockWithPassword, vault } from "@/lib/crypto/vault";
import { toArrayBuffer } from "@/lib/bytes";
import { db, getMeta, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { applyBatch } from "@/lib/sync/apply";
import {
  acquireDoc,
  applyRemote,
  flushDoc,
  releaseDoc,
  withDetachedDoc,
  withDocFromStorage,
} from "@/lib/sync/docs";
import { createFolder, createNote, moveFolder, moveNote } from "@/lib/sync/mutations";
import { FRAGMENT } from "@/lib/sync/ydoc";
import type { Note } from "@/lib/types";
import { lockNote, unlockNote } from "@/lib/vault/actions";
import {
  lockFolder,
  lockUncovered,
  resumeUnlockJob,
  unlockFolder,
  unlockUnrecorded,
} from "@/lib/vault/cascade";
import { settleLockMoves } from "@/lib/vault/record-writes";
import {
  BY_HAND,
  LOCK_RECORD,
  addSealedFiles,
  readLockedBy,
  recordKeyOf,
  sealFiles,
  sealedFilesIn,
} from "@/lib/vault/sealed-record";
import { SyncEngine } from "@/lib/sync/engine";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A folder's unlock takes off only the notes whose own sealed record says
 * that folder's lock keeps them locked (vault/sealed-record): where a note is
 * and why it is locked are what the server says.
 */

const PASSWORD = "パスワード";
let record: Parameters<typeof unlockWithPassword>[0];

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  const prepared = await prepareVault(PASSWORD, FAST_ARGON);
  record = { ...prepared.record, passkeys: [], version: 1 };
  prepared.adopt();
});

afterEach(() => vault.lock());

function acceptingServer() {
  return fakeConvex({
    "vault:setFolderLock": () => ({ status: "ok" }),
    "vault:lockNote": () => ({ status: "ok" }),
    "vault:unlockNote": () => ({ status: "ok" }),
    "attachments:urls": () => ({}),
  });
}

type Server = ReturnType<typeof acceptingServer>;

/** A note with a line in it, everything of it sent. */
async function noteWith(folderId: string | null, title: string, line: string) {
  const noteId = await createNote({ folderId, title });
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText(line)]);
    container.insert(0, [para]);
    group.insert(0, [container]);
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
  await sent(noteId);
  return noteId;
}

/** Everything of a note stored here taken as sent, and this device caught up with it. */
async function sent(noteId: string) {
  const rows = await db().updates.where("noteId").equals(noteId).toArray();
  const note = (await db().notes.get(noteId))!;
  let seq = note.lastUpdateSeq;
  for (const row of rows) {
    if (row.pushed === 1) continue;
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  // Put whole: updated in place, the test database gives a row's
  // ArrayBuffers (a locked note's sealed title and key) back as objects.
  await db().notes.put({ ...note, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  await db().outbox.clear();
}

/** As {@link sent} says: a locked note's sealed title and key put back as they were after `run` updates its row. */
async function keepingSealed(noteId: string, run: () => Promise<unknown>) {
  const { titleSealed, wrappedKey } = (await db().notes.get(noteId))!;
  await run();
  await db().notes.put({ ...(await db().notes.get(noteId))!, titleSealed, wrappedKey });
}

/** The server's word on a note's row: whatever it likes, with later stamps. */
async function serverSays(noteId: string, change: Partial<Note>) {
  const row = (await db().notes.get(noteId))!;
  const later = { t: Date.now() + 1000, d: "elsewhere" };
  await applyBatch({
    headSeq: 9,
    cursor: 9,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [
      {
        ...row,
        ...change,
        ts: { ...row.ts, place: later, lock: later },
        seq: (row.seq ?? 0) + 9,
      },
    ],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
}

const unlocked = (server: Server) =>
  server.callsTo("vault:unlockNote").map((call) => call.args.noteId);
const keyOf = async (noteId: string) => recordKeyOf((await db().notes.get(noteId))!);
/** What the note's record says keeps it locked: null for nothing, "unreadable" for what does not open. */
const by = async (noteId: string) => {
  const recordKey = await keyOf(noteId);
  const said = await withDetachedDoc(noteId, (doc) => readLockedBy(doc, recordKey));
  return said.state === "said" ? said.by : said.state === "absent" ? null : "unreadable";
};
const filesOf = async (noteId: string) => {
  const recordKey = await keyOf(noteId);
  return withDetachedDoc(noteId, (doc) => sealedFilesIn(doc, recordKey));
};

describe("a folder's unlock goes by each note's sealed record", () => {
  test("what a lock writes: the folder's lock, or by hand", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    await lockFolder(server.client, null, work);
    expect(await by(memo)).toBe(work);
    const diary = await noteWith(null, "日記", "ひみつ");
    expect((await lockNote(server.client, diary)).status).toBe("ok");
    expect(await by(diary)).toBe(BY_HAND);
    // Made in a locked folder: that folder's from the start.
    const made = await createNote({ folderId: work, title: "新しいメモ" });
    expect(await by(made)).toBe(work);
  });

  test("a note another folder's lock keeps locked, said by the server to be in this one: left locked", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    server.calls.length = 0;

    await serverSays(account, { folderId: work });
    const result = await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([memo]);
    expect((await db().notes.get(account))!.locked).toBe(true);
    expect(result).toMatchObject({ total: 1, done: 1, kept: 1, pending: [], unrecorded: [] });
  });

  test("a note locked by hand, said by the server to be the folder's: left locked", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    const diary = await noteWith(null, "日記", "ひみつ");
    await lockFolder(server.client, null, work);
    await lockNote(server.client, diary);
    server.calls.length = 0;

    await serverSays(diary, { folderId: work, lockOrigin: "folder" });
    await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([memo]);
    expect((await db().notes.get(diary))!.locked).toBe(true);
  });

  test("moved by the person from one locked folder to another: the other's unlock takes it off", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    server.calls.length = 0;

    await keepingSealed(account, () => moveNote(account, work));
    await settleLockMoves();
    expect(await by(account)).toBe(work);
    await sent(account);
    await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([account]);
  });

  test("moved with the vault closed: written in once it opens", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);

    vault.lock();
    await keepingSealed(account, () => moveNote(account, work));
    expect(await settleLockMoves()).toBe(0);
    expect(await getMeta(META.lockMoves, {})).toMatchObject({
      [account]: { from: bank, to: work },
    });
    await unlockWithPassword(record, PASSWORD);
    expect(await settleLockMoves()).toBe(1);
    expect(await by(account)).toBe(work);
    expect(await getMeta(META.lockMoves, null)).toBeNull();
  });

  test("a move written by two windows at once: written once, as the person left the note", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    vault.lock();
    await keepingSealed(account, () => moveNote(account, work));
    await unlockWithPassword(record, PASSWORD);

    // The browser's Web Locks, as every window of the app sees them.
    const queues = new Map<string, Promise<unknown>>();
    const locks = {
      request: (name: string, run: () => Promise<unknown>) => {
        const turn = (queues.get(name) ?? Promise.resolve()).then(() => run());
        queues.set(
          name,
          turn.catch(() => undefined),
        );
        return turn;
      },
    };
    vi.stubGlobal("navigator", { ...navigator, locks });
    try {
      // The same code, as another window has it.
      const other: typeof import("@/lib/vault/record-writes") =
        // @ts-expect-error: a module path with a query, which TypeScript does not resolve.
        await import("@/lib/vault/record-writes?another-window");
      expect(other.settleLockMoves).not.toBe(settleLockMoves);
      await Promise.all([settleLockMoves(), other.settleLockMoves()]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await getMeta(META.lockMoves, null)).toBeNull();
    expect(await by(account)).toBe(work);
  });

  test("moved out from under any lock: no folder's unlock takes it off after, wherever the server says it is", async () => {
    const server = acceptingServer();
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, bank);
    server.calls.length = 0;

    await keepingSealed(account, () => moveNote(account, null));
    await settleLockMoves();
    expect(await by(account)).toBe(BY_HAND);
    await sent(account);
    await serverSays(account, { folderId: bank });
    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
  });

  test("a sealed body the server sends again, older than what is stored here: not taken, and no folder's unlock goes by it", async () => {
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    const served: { body?: unknown } = {};
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => ({ status: "ok" }),
      "vault:unlockNote": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
      "notes:getBodies": () => ({ truncated: false, bodies: [served.body] }),
    });
    await lockFolder(server.client, null, bank);
    const sealedAtLock = (await db().snapshots.get(account))!;
    server.calls.length = 0;

    await keepingSealed(account, () => moveNote(account, null));
    await settleLockMoves();
    expect(await by(account)).toBe(BY_HAND);
    await sent(account);
    // The note's sealed body as it was locked, said to reach as far as it does now.
    served.body = {
      noteId: account,
      keyEpoch: sealedAtLock.keyEpoch,
      snapshot: {
        payload: toArrayBuffer(sealedAtLock.data),
        iv: toArrayBuffer(sealedAtLock.iv!),
        coversThroughSeq: (await db().notes.get(account))!.lastUpdateSeq,
      },
      updates: [],
    };
    const engine = new SyncEngine(server.client);
    (engine as unknown as { stopped: boolean }).stopped = false;
    await engine.fetchBodies([account]);
    expect(server.callsTo("notes:getBodies")).toHaveLength(1);
    expect(await by(account)).toBe(BY_HAND);

    await serverSays(account, { folderId: bank });
    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
  });

  test("moved by the person from where the server said it was: written all the same", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    server.calls.length = 0;

    await serverSays(account, { folderId: work });
    await keepingSealed(account, () => moveNote(account, null));
    await settleLockMoves();
    expect(await by(account)).toBe(BY_HAND);
    expect(await getMeta(META.lockMoves, null)).toBeNull();
    await sent(account);
    await serverSays(account, { folderId: bank });
    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
  });

  test("a note locked by hand stays so when the person moves it under a folder's lock", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const diary = await noteWith(bank, "日記", "ひみつ");
    await lockNote(server.client, diary);
    await lockFolder(server.client, null, bank);
    await lockFolder(server.client, null, work);
    await keepingSealed(diary, () => moveNote(diary, work));
    await settleLockMoves();
    expect(await by(diary)).toBe(BY_HAND);
  });

  test("a folder moved under another lock: its notes now that lock's", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const inner = await createFolder({ parentId: bank, name: "明細" });
    const statement = await noteWith(inner, "明細", "残高");
    await lockFolder(server.client, null, bank);
    await lockFolder(server.client, null, work);
    expect(await by(statement)).toBe(bank);

    await moveFolder(inner, work);
    await settleLockMoves();
    expect(await by(statement)).toBe(work);
  });

  test("a folder moved under another lock: a note the server said was in it, under a third lock, keeps that one", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const hobby = await createFolder({ parentId: null, name: "趣味" });
    const papers = await createFolder({ parentId: work, name: "資料" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, bank);
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, hobby);
    expect(await by(account)).toBe(bank);
    server.calls.length = 0;

    await serverSays(account, { folderId: papers });
    await keepingSealed(account, () => moveFolder(papers, hobby));
    await settleLockMoves();
    expect(await by(account)).toBe(bank);
    await sent(account);
    await unlockFolder(server.client, null, hobby);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
  });

  test("a note the person moved, then a folder the server said it was in moved before that was written: the folder's move goes by the record", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const hobby = await createFolder({ parentId: null, name: "趣味" });
    const travel = await createFolder({ parentId: null, name: "旅行" });
    const kept = await createFolder({ parentId: work, name: "保管" });
    const shelf = await createFolder({ parentId: hobby, name: "棚" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    for (const folder of [bank, work, hobby, travel]) await lockFolder(server.client, null, folder);
    expect(await by(account)).toBe(bank);
    vault.lock();
    // Moved by the person while the vault is closed, from where the server
    // said it was: waits to be written.
    await serverSays(account, { folderId: kept });
    await keepingSealed(account, () => moveNote(account, hobby));
    // A folder the server then says it is in, moved by the person.
    await serverSays(account, { folderId: shelf });
    await keepingSealed(account, () => moveFolder(shelf, travel));
    await unlockWithPassword(record, PASSWORD);
    await settleLockMoves();
    expect(await by(account)).not.toBe(travel);
  });

  test("inside two locks: the inner one's unlock hands its notes over to the outer one's, whose unlock then takes them off", async () => {
    const server = acceptingServer();
    const outer = await createFolder({ parentId: null, name: "個人" });
    const inner = await createFolder({ parentId: outer, name: "銀行" });
    const account = await noteWith(inner, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, inner);
    await lockFolder(server.client, null, outer);
    expect(await by(account)).toBe(inner);
    server.calls.length = 0;

    const first = await unlockFolder(server.client, null, inner);
    expect(first).toMatchObject({ total: 0, kept: 1 });
    await settleLockMoves();
    expect(await by(account)).toBe(outer);
    await sent(account);
    await unlockFolder(server.client, null, outer);
    expect(unlocked(server)).toEqual([account]);
  });

  test("a note whose record says nothing (locked before records were kept): left for the person, unlocked once chosen", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    const old = await noteWith(work, "古いメモ", "前から");
    await lockFolder(server.client, null, work);
    // As a note locked by an earlier version is: no record.
    const doc = await acquireDoc(old);
    doc.getMap(LOCK_RECORD).delete("by");
    await flushDoc(old);
    await releaseDoc(old);
    await sent(old);
    server.calls.length = 0;

    const result = await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([memo]);
    expect(result).toMatchObject({ total: 1, done: 1, unrecorded: [old] });
    expect((await db().notes.get(old))!.locked).toBe(true);
    // Not part of what is left to finish: the person decides.
    expect(await getMeta(META.unlockJob, null)).toBeNull();

    const chosen = await unlockUnrecorded(server.client, null, work, [old]);
    expect(chosen).toMatchObject({ total: 1, done: 1, pending: [] });
    expect(unlocked(server)).toEqual([memo, old]);
    expect((await db().notes.get(old))!.locked).toBe(false);
  });

  test("chosen only while the folder's lock is still off, and only notes its unlock would have taken off", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const old = await noteWith(work, "古いメモ", "前から");
    const diary = await noteWith(null, "日記", "ひみつ");
    await lockFolder(server.client, null, work);
    await lockNote(server.client, diary);
    for (const id of [old, diary]) {
      const doc = await acquireDoc(id);
      doc.getMap(LOCK_RECORD).delete("by");
      await flushDoc(id);
      await releaseDoc(id);
      await sent(id);
    }
    await unlockFolder(server.client, null, work);
    server.calls.length = 0;

    // Not in the folder: not taken off, whatever was chosen.
    await unlockUnrecorded(server.client, null, work, [diary]);
    expect(unlocked(server)).toEqual([]);
    // Locked again meanwhile: nothing.
    await lockFolder(server.client, null, work);
    const again = await unlockUnrecorded(server.client, null, work, [old]);
    expect(again.failed).toBe("relocked");
    expect(unlocked(server)).toEqual([]);
  });

  test("a folder's unlock finished later goes by the records too", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    await unlockFolder(server.client, null, work);
    server.calls.length = 0;

    // Left to finish (say, cut short), with a note the server has put there since.
    await serverSays(account, { folderId: work });
    const folder = (await db().folders.get(work))!;
    await setMeta(META.unlockJob, [{ folderId: work, noteIds: [account], lockTs: folder.ts.lock }]);
    await resumeUnlockJob(server.client, null);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });

  test("an unlock taken up again: the notes it leaves for having no record, to ask about by folder", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const old = await noteWith(work, "古いメモ", "前から");
    await lockFolder(server.client, null, work);
    // As a note locked by an earlier version is: no record.
    const doc = await acquireDoc(old);
    doc.getMap(LOCK_RECORD).delete("by");
    await flushDoc(old);
    await releaseDoc(old);
    await sent(old);
    await unlockFolder(server.client, null, work);
    server.calls.length = 0;

    // Cut short with the note still to do.
    const folder = (await db().folders.get(work))!;
    await setMeta(META.unlockJob, [{ folderId: work, noteIds: [old], lockTs: folder.ts.lock }]);
    const result = await resumeUnlockJob(server.client, null);
    expect(result?.asks).toEqual([{ folderId: work, noteIds: [old] }]);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(old))!.locked).toBe(true);
  });

  test("a lock writes its record afresh: what was written in it while the note was plain does not count", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const diary = await noteWith(null, "日記", "ひみつ");
    const doc = await acquireDoc(diary);
    doc.transact(() => {
      doc.getMap(LOCK_RECORD).set("by", work);
      doc.getMap(LOCK_RECORD).set("file:someone-elses", diary);
    });
    await flushDoc(diary);
    await releaseDoc(diary);
    await sent(diary);

    await lockNote(server.client, diary);
    expect(await by(diary)).toBe(BY_HAND);
    expect(await filesOf(diary)).toEqual([]);
  });

  test("a record written by whoever can write to the server, while the note is being locked: not the note's word", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    // As the lock goes on, an edit from the server that names work, taken
    // into the open document while the note is still plain here.
    const forged = new Y.Doc();
    forged.clientID = 0xffffffff;
    forged.getMap(LOCK_RECORD).set("by", work);
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => {
        applyRemote(account, Y.encodeStateAsUpdate(forged));
        return { status: "ok" };
      },
      "vault:unlockNote": () => ({ status: "ok" }),
      "notes:compact": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    await lockFolder(server.client, null, work);
    await acquireDoc(account);
    try {
      await lockFolder(server.client, null, bank);
      expect(await new SyncEngine(server.client).compact(account)).toBe(true);
    } finally {
      await releaseDoc(account);
    }
    expect(await by(account)).not.toBe(work);
    await serverSays(account, { folderId: work });
    await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([]);
  });

  test("locked elsewhere, its sealed body not here yet: no folder's unlock goes by what was here before", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    await lockFolder(server.client, null, work);
    const diary = await noteWith(null, "日記", "ひみつ");
    // While it is plain, a record that names work.
    const plain = (await db().notes.get(diary))!;
    const forged = new Y.Doc();
    forged.getMap(LOCK_RECORD).set("by", work);
    await applyBatch({
      headSeq: 9,
      cursor: 9,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [],
      updates: [
        {
          noteId: diary,
          seq: plain.lastUpdateSeq + 1,
          opId: "planted",
          keyEpoch: plain.keyEpoch,
          payload: toArrayBuffer(Y.encodeStateAsUpdate(forged)),
        },
      ],
      snapshots: [],
      attachments: [],
    } as never);
    // Locked by hand elsewhere: the lock's row, and none of its sealed body.
    const epoch = plain.keyEpoch + 1;
    const { wrapped } = await vault.createNoteKey(diary, epoch);
    await keepingSealed(diary, () =>
      serverSays(diary, {
        locked: true,
        keyEpoch: epoch,
        wrappedKey: wrapped,
        lockOrigin: "folder",
        folderId: work,
      }),
    );
    await db().notes.put({ ...(await db().notes.get(diary))!, wrappedKey: wrapped });
    const body = (await db().bodies.get(diary))!;
    expect(body.keyEpoch).toBeLessThan(epoch);

    await unlockFolder(server.client, null, work);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(diary))!.locked).toBe(true);
  });

  test("locked elsewhere, its sealed body not here yet: not unlocked by hand from what was here before either", async () => {
    const server = acceptingServer();
    const diary = await noteWith(null, "日記", "ひみつ");
    const plain = (await db().notes.get(diary))!;
    // Locked by hand elsewhere: the lock's row, and none of its sealed body.
    const epoch = plain.keyEpoch + 1;
    const { wrapped } = await vault.createNoteKey(diary, epoch);
    await keepingSealed(diary, () =>
      serverSays(diary, { locked: true, keyEpoch: epoch, wrappedKey: wrapped }),
    );
    await db().notes.put({ ...(await db().notes.get(diary))!, wrappedKey: wrapped });
    expect((await db().bodies.get(diary))!.keyEpoch).toBeLessThan(epoch);

    // Unlocked from that, what was written under the lock elsewhere would be written over.
    expect(await unlockNote(server.client, diary)).toEqual({ status: "skipped", reason: "behind" });
    // Nor after something is typed in it here: a save is not that body.
    const doc = await acquireDoc(diary);
    doc.getMap("scratch").set("typed", 1);
    await flushDoc(diary);
    await releaseDoc(diary);
    expect((await db().bodies.get(diary))!.keyEpoch).toBeLessThan(epoch);
    expect(await unlockNote(server.client, diary)).toEqual({ status: "skipped", reason: "behind" });

    // Nor with no body here at all when it is typed in, the edit then back from the server.
    await db().bodies.delete(diary);
    const again = await acquireDoc(diary);
    again.getMap("scratch").set("typed", 2);
    await flushDoc(diary);
    await releaseDoc(diary);
    const seq = (await db().notes.get(diary))!.lastUpdateSeq + 5;
    await db().notes.update(diary, { lastUpdateSeq: seq });
    await db().bodies.update(diary, { throughSeq: seq });
    expect((await db().bodies.get(diary))!.keyEpoch).toBeLessThan(epoch);
    expect(await unlockNote(server.client, diary)).toEqual({ status: "skipped", reason: "behind" });
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(diary))!.locked).toBe(true);
  });

  test("a note folded into one sealed version (compaction, sealing again) keeps its record", async () => {
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => ({ status: "ok" }),
      "notes:compact": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    const work = await createFolder({ parentId: null, name: "仕事" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    await lockFolder(server.client, null, work);
    const sealed = await sealFiles(await keyOf(memo), ["own-file"]);
    const doc = await acquireDoc(memo);
    addSealedFiles(doc, sealed);
    await flushDoc(memo);
    await releaseDoc(memo);
    await sent(memo);

    const engine = new SyncEngine(server.client);
    expect(await engine.compact(memo)).toBe(true);
    expect(await db().updates.where("noteId").equals(memo).count()).toBe(0);
    expect(server.callsTo("notes:compact")[0]!.args.iv).toBeDefined();
    expect(await by(memo)).toBe(work);
    expect(await filesOf(memo)).toEqual(["own-file"]);
  });
  test("an edit kept only in the open document, sent by the server as the note was locked: a move is still written where it is kept, and so is what is typed after", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    const forged = new Y.Doc();
    forged.clientID = 0xffffffff;
    forged.getMap(LOCK_RECORD).set("by", work);
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": (args) => {
        if (args.noteId === account) applyRemote(account, Y.encodeStateAsUpdate(forged));
        return { status: "ok" };
      },
      "vault:unlockNote": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    await lockFolder(server.client, null, work);
    const doc = await acquireDoc(account);
    try {
      await lockFolder(server.client, null, bank);
      await keepingSealed(account, () => moveNote(account, work));
      await settleLockMoves();
      // Typed in the open note after that.
      const para = new Y.XmlElement("paragraph");
      para.insert(0, [new Y.XmlText("追記")]);
      const container = new Y.XmlElement("blockContainer");
      container.insert(0, [para]);
      (doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).push([container]);
      await flushDoc(account);
    } finally {
      await releaseDoc(account);
    }
    const recordKey = await keyOf(account);
    const stored = await withDocFromStorage(account, async (d) => ({
      said: await readLockedBy(d, recordKey),
      text: d.getXmlFragment(FRAGMENT).toString(),
    }));
    expect(stored.said).toEqual({ state: "said", by: work });
    expect(stored.text).toContain("追記");
  });

  test("locked for a folder's lock: its record names that folder, wherever the server says the note is as it is locked", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    const plan = await noteWith(work, "予定", "出張");
    await lockFolder(acceptingServer().client, null, bank);
    let moved = false;
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": async (args) => {
        // As the first is locked, the server says the other is under bank's lock.
        if (!moved) {
          moved = true;
          await serverSays(args.noteId === memo ? plan : memo, { folderId: bank });
        }
        return { status: "ok" };
      },
      "vault:unlockNote": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    await lockFolder(server.client, null, work);
    expect(await by(memo)).toBe(work);
    expect(await by(plan)).toBe(work);
    server.calls.length = 0;
    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
  });

  test("a folder's lock cut short and finished later: for that folder, wherever the server says the note is by then", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const memo = await noteWith(work, "議事録", "来週の会議");
    const plan = await noteWith(work, "予定", "出張");
    await lockFolder(acceptingServer().client, null, bank);
    const refusing = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": (args) =>
        args.noteId === plan ? { status: "failed", reason: "refused" } : { status: "ok" },
      "attachments:urls": () => ({}),
    });
    const first = await lockFolder(refusing.client, null, work);
    expect(first.pending.map((p) => p.noteId)).toEqual([plan]);
    await serverSays(plan, { folderId: bank });

    const finished = await lockUncovered(acceptingServer().client, null);
    expect(finished.finished).toBe(1);
    expect(await by(memo)).toBe(work);
    expect(await by(plan)).toBe(work);
  });

  test("moved back while its move was being written: written back", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, bank);
    vault.lock();
    await keepingSealed(account, () => moveNote(account, work));
    await unlockWithPassword(record, PASSWORD);

    // As the move is written, the person moves it back.
    const noteKey = vault.noteKey.bind(vault);
    let back = false;
    const spy = vi.spyOn(vault, "noteKey").mockImplementation(async (...args) => {
      if (!back) {
        back = true;
        await keepingSealed(account, () => moveNote(account, bank));
      }
      return noteKey(...args);
    });
    try {
      expect(await settleLockMoves()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(back).toBe(true);
    expect(await getMeta(META.lockMoves, {})).toMatchObject({
      [account]: { from: work, to: bank },
    });
    expect(await settleLockMoves()).toBe(1);
    expect(await by(account)).toBe(bank);
    expect(await getMeta(META.lockMoves, null)).toBeNull();
  });
  test("an edit the server sent as the note was locked, writing and taking out what keeps it locked: a compaction seals the record as stored, not as the open note has it", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    const forged = new Y.Doc();
    forged.clientID = 0xffffffff;
    forged.getMap(LOCK_RECORD).set("by", work);
    forged.getMap(LOCK_RECORD).delete("by");
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": (args) => {
        if (args.noteId === account) applyRemote(account, Y.encodeStateAsUpdate(forged));
        return { status: "ok" };
      },
      "vault:unlockNote": () => ({ status: "ok" }),
      "notes:compact": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    await lockFolder(server.client, null, work);
    await acquireDoc(account);
    try {
      await lockFolder(server.client, null, bank);
      expect(await new SyncEngine(server.client).compact(account)).toBe(true);
    } finally {
      await releaseDoc(account);
    }
    const recordKey = await keyOf(account);
    expect(await withDocFromStorage(account, (d) => readLockedBy(d, recordKey))).toEqual({
      state: "said",
      by: bank,
    });
  });
  test("moved out from under a folder's lock with the vault closed, put back by the server before the move is written: that folder's unlock leaves it locked", async () => {
    const server = acceptingServer();
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, bank);
    vault.lock();
    await keepingSealed(account, () => moveNote(account, null));
    await unlockWithPassword(record, PASSWORD);
    await serverSays(account, { folderId: bank });
    server.calls.length = 0;

    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
    expect((await db().notes.get(account))!.locked).toBe(true);
  });

  test("a move not written yet counts in a folder's unlock all the same: as the person left the note", async () => {
    const server = acceptingServer();
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, bank);
    vault.lock();
    await keepingSealed(account, () => moveNote(account, null));
    await unlockWithPassword(record, PASSWORD);
    await serverSays(account, { folderId: bank });
    server.calls.length = 0;
    // Not written in the record: as when writing it fails here.
    const said = await withDocFromStorage(account, async (d) =>
      readLockedBy(d, await keyOf(account)),
    );
    expect(said).toEqual({ state: "said", by: bank });

    const { unlockNote } = await import("@/lib/vault/actions");
    expect(await unlockNote(server.client, account, { folder: bank })).toEqual({
      status: "skipped",
      reason: "notThisLock",
    });
    expect(unlocked(server)).toEqual([]);
  });

  test("a locked note whose record cannot be read here keeps no other move from being written", async () => {
    const server = acceptingServer();
    const bank = await createFolder({ parentId: null, name: "銀行" });
    const broken = await noteWith(bank, "メモ", "なにか");
    const account = await noteWith(bank, "口座", "暗証番号 1234");
    await lockFolder(server.client, null, bank);
    vault.lock();
    await keepingSealed(broken, () => moveNote(broken, null));
    await keepingSealed(account, () => moveNote(account, null));
    await unlockWithPassword(record, PASSWORD);
    // An edit said to be sealed for it that does not open.
    const row = (await db().notes.get(broken))!;
    await db().updates.add({
      noteId: broken,
      seq: row.lastUpdateSeq + 1,
      opId: "garbled",
      keyEpoch: row.keyEpoch,
      data: crypto.getRandomValues(new Uint8Array(64)),
      iv: crypto.getRandomValues(new Uint8Array(12)),
      pushed: 1,
      createdAt: Date.now(),
    });
    await db().notes.put({ ...row, lastUpdateSeq: row.lastUpdateSeq + 1 });
    await db().bodies.update(broken, { throughSeq: row.lastUpdateSeq + 1 });

    expect(await settleLockMoves()).toBe(1);
    expect(await by(account)).toBe(BY_HAND);
    await serverSays(account, { folderId: bank });
    await serverSays(broken, { folderId: bank });
    server.calls.length = 0;
    await unlockFolder(server.client, null, bank);
    expect(unlocked(server)).toEqual([]);
  });
});
