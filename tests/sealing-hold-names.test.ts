import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { ctx } from "@/lib/crypto/context";
import { open } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { flushUploads, stageUpload } from "@/lib/media/attachments";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { applyBatch } from "@/lib/sync/apply";
import { SyncEngine } from "@/lib/sync/engine";
import { createNote, renameNote } from "@/lib/sync/mutations";
import { enqueue } from "@/lib/sync/outbox";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { lockNote } from "@/lib/vault/actions";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A title, first line or file given a note in the moment this device locks
 * it (sync/sealing-hold) goes only once the lock is through or not: sealed,
 * or left out, for a note it left locked; never in plain.
 */

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  (await prepareVault("パスワード", FAST_ARGON)).adopt();
});

afterEach(() => {
  vi.restoreAllMocks();
  vault.lock();
});

/** A note with a line in it, everything of it sent and this device caught up. */
async function noteWith(line: string) {
  const noteId = await createNote({ folderId: null, title: "口座" });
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
  const note = (await db().notes.get(noteId))!;
  let seq = note.lastUpdateSeq;
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  await db().notes.put({ ...note, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  await db().outbox.clear();
  return noteId;
}

function engineOn(client: ReturnType<typeof fakeConvex>["client"]) {
  const engine = new SyncEngine(client);
  (engine as unknown as { stopped: boolean }).stopped = false;
  return engine;
}

test("a title, first line or file given a note as it is locked here goes only as the lock leaves it, never in plain", async () => {
  const noteId = await noteWith("メモ");
  type Op = {
    opId: string;
    kind: string;
    title?: { value: unknown; sealed?: unknown };
    preview?: { value: unknown };
  };
  const pushed: Op[] = [];
  const reserved: Record<string, unknown>[] = [];
  let renamed: Promise<void> | undefined;
  const drain = () => (engine as unknown as { drain(): Promise<void> }).drain();
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "attachments:reserve": (args) => {
      reserved.push(args);
      throw new Error("offline");
    },
    "sync:push": (args) => {
      const ops = args.ops as Op[];
      pushed.push(...ops);
      return {
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: ops.map((op) => ({ opId: op.opId, status: "ok" })),
      };
    },
    "vault:lockNote": async () => {
      const note = (await db().notes.get(noteId))!;
      await enqueue({
        kind: "note",
        entityId: noteId,
        payload: { kind: "note", noteId, preview: { value: "秘密の一行", ts: note.ts.preview } },
      });
      renamed = renameNote(noteId, "新しい名前");
      await stageUpload({ noteId, file: new File(["中身"], "秘密.txt", { type: "text/plain" }) });
      await drain();
      await flushUploads(server.client);
      // Nothing of the note went while it was held.
      expect(pushed.filter((op) => op.kind === "note")).toHaveLength(0);
      expect(reserved).toHaveLength(0);
      return { status: "ok" };
    },
  });
  const engine = engineOn(server.client);
  (engine as unknown as { leader: boolean }).leader = true;
  expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  await renamed;
  // Sent as the engine next drains (one may be under way already).
  await vi.waitFor(
    async () => {
      await drain();
      expect(
        await db()
          .outbox.filter((entry) => entry.entityId === noteId)
          .count(),
      ).toBe(0);
    },
    { timeout: 5000 },
  );
  // fake-indexeddb gives back a Blob that cannot be read: read as it was put.
  const rows = (await db().pendingUploads.toArray()).map((row) => ({
    ...row,
    blob: new Blob(["中身"], { type: "text/plain" }),
    retryAt: undefined,
    failures: undefined,
  }));
  vi.spyOn(db().pendingUploads, "toArray").mockResolvedValue(rows);
  await flushUploads(server.client);

  const noteOps = pushed.filter((op) => op.kind === "note");
  expect(noteOps.some((op) => op.title?.value != null || op.preview?.value != null)).toBe(false);
  // The rename went sealed, as the lock left the note.
  expect(noteOps.some((op) => op.title?.value === null && op.title.sealed)).toBe(true);
  expect((await db().notes.get(noteId))?.title).toBeNull();
  // The file goes up encrypted, its name unsent.
  expect(reserved).toHaveLength(1);
  expect(reserved[0]).toMatchObject({ locked: true, name: null });
});

test("a first line queued in plain for a note locked since is not sent, the rest of the change is", async () => {
  const noteId = await noteWith("メモ");
  const pushed: Record<string, unknown>[] = [];
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "sync:push": (args) => {
      const ops = args.ops as { opId: string }[];
      pushed.push(...ops);
      return {
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: ops.map((op) => ({ opId: op.opId, status: "ok" })),
      };
    },
    "vault:lockNote": () => ({ status: "ok" }),
  });
  const engine = engineOn(server.client);
  (engine as unknown as { leader: boolean }).leader = true;
  const note = (await db().notes.get(noteId))!;
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: { kind: "note", noteId, preview: { value: "秘密の一行", ts: note.ts.preview } },
  });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: {
      kind: "note",
      noteId,
      title: { value: "秘密の名前", preview: "秘密", ts: note.ts.title },
      pin: { pinned: true, ts: note.ts.pin },
    },
  });
  // Locked meanwhile, before they went (offline, say).
  await db().notes.update(noteId, { locked: true, keyEpoch: note.keyEpoch + 1 });
  await (engine as unknown as { drain(): Promise<void> }).drain();
  expect(JSON.stringify(pushed)).not.toContain("秘密");
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toMatchObject({ kind: "note", noteId, pin: { pinned: true } });
  expect(await db().outbox.count()).toBe(0);
});

test("a first line typed just before another device's lock comes in is not sent in plain after it", async () => {
  const noteId = await noteWith("メモ");
  const pushed: Record<string, unknown>[] = [];
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "notes:getBodies": () => ({ truncated: false, bodies: [] }),
    "sync:push": (args) => {
      const ops = args.ops as { opId: string }[];
      pushed.push(...ops);
      return {
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: ops.map((op) => ({ opId: op.opId, status: "ok" })),
      };
    },
  });
  const engine = engineOn(server.client);
  (engine as unknown as { leader: boolean }).leader = true;
  const note = (await db().notes.get(noteId))!;
  // Typed here: its first line queued in plain.
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: { kind: "note", noteId, preview: { value: "秘密の一行", ts: note.ts.preview } },
  });
  // Then the other device's lock comes in, before the queue goes.
  const epoch = note.keyEpoch + 1;
  const { wrapped } = await vault.createNoteKey(noteId, epoch);
  const later = { t: note.ts.lock.t + 10, d: "other" };
  await applyBatch({
    headSeq: 50,
    cursor: 50,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [
      {
        ...note,
        locked: true,
        keyEpoch: epoch,
        wrappedKey: wrapped,
        lockOrigin: "manual",
        title: null,
        preview: null,
        ts: { ...note.ts, lock: later, title: later, preview: later },
        seq: 50,
      },
    ],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
  expect((await db().notes.get(noteId))!.locked).toBe(true);
  await (engine as unknown as { drain(): Promise<void> }).drain();
  expect(JSON.stringify(pushed)).not.toContain("秘密");
});

/** The note's key made by the next lock, kept as it is made. */
function keepLockKey(): { key?: CryptoKey; epoch?: number } {
  const kept: { key?: CryptoKey; epoch?: number } = {};
  const real = vault.createNoteKey.bind(vault);
  vi.spyOn(vault, "createNoteKey").mockImplementation(async (noteId, epoch) => {
    const made = await real(noteId, epoch);
    kept.key = made.key;
    kept.epoch = epoch;
    return made;
  });
  return kept;
}

const titleIn = async (
  noteId: string,
  key: CryptoKey,
  epoch: number,
  sealed: { ct: ArrayBuffer; iv: ArrayBuffer },
) =>
  new TextDecoder().decode(
    await open(
      key,
      new Uint8Array(sealed.ct),
      new Uint8Array(sealed.iv),
      ctx.noteTitle(noteId, epoch),
    ),
  );

const quietServer = (onLock: (args: Record<string, unknown>) => Promise<void> | void = () => {}) =>
  fakeConvex({
    "attachments:urls": () => ({}),
    "sync:push": (args) => ({
      serverTime: Date.now(),
      activePeers: 0,
      shouldCompact: [],
      results: (args.ops as { opId: string }[]).map((op) => ({ opId: op.opId, status: "ok" })),
    }),
    "vault:lockNote": async (args) => {
      await onLock(args);
      return { status: "ok" };
    },
  });

test("a rename made as the lock gets ready (before it holds the note) is the title it seals", async () => {
  const noteId = await noteWith("メモ");
  const kept = keepLockKey();
  const real = vi.mocked(vault.createNoteKey).getMockImplementation()!;
  vi.mocked(vault.createNoteKey).mockImplementation(async (id, epoch) => {
    await renameNote(noteId, "新しい名前");
    return real(id, epoch);
  });
  let sealed: { ct: ArrayBuffer; iv: ArrayBuffer } | undefined;
  const server = quietServer((args) => {
    sealed = args.titleSealed as typeof sealed;
  });
  expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  expect(await titleIn(noteId, kept.key!, kept.epoch!, sealed!)).toBe("新しい名前");
});

test("renames typed one after another as the note is locked land in the order typed", async () => {
  const noteId = await noteWith("メモ");
  const kept = keepLockKey();
  const typed: Promise<void>[] = [];
  const server = quietServer(async () => {
    typed.push(renameNote(noteId, "A", { settle: false }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    typed.push(renameNote(noteId, "AB", { settle: false }));
    // The lock lets go after both are waiting, the later begun nearer its end.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  // fake-indexeddb gives the stored wrapped key back mangled: the lock's key, as unwrapped.
  vi.spyOn(vault, "noteKey").mockImplementation(async () => kept.key!);
  expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  await Promise.all(typed);
  // In the order they were queued, each sealed under the lock's key.
  const queued = (await db().outbox.orderBy("createdAt").toArray())
    .map((entry) => entry.payload as { title?: { sealed?: { ct: ArrayBuffer; iv: ArrayBuffer } } })
    .filter((payload) => payload.title?.sealed);
  const titles = [];
  for (const payload of queued) {
    titles.push(await titleIn(noteId, kept.key!, kept.epoch!, payload.title!.sealed!));
  }
  expect(titles).toEqual(["A", "AB"]);
});
