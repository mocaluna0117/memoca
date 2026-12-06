import "fake-indexeddb/auto";
import type { ConvexReactClient } from "convex/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
// Loaded by the sync engine only when it gets round to them, which can be
// after a test is over: loaded here, before any test, instead.
import "@/lib/media/attachments";
import "@/lib/media/report-refs";
import "@/lib/search/yomi";
import "@/lib/sync/mutations";
import "@/lib/sync/versions";
import { applyBatch } from "@/lib/sync/apply";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { SyncEngine } from "@/lib/sync/engine";
import type { Note } from "@/lib/types";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, zero } from "./helpers/seed";

/*
 * A note locked here, typed in while offline, and unlocked on another device
 * before what was typed went: what was typed is sealed under the key the
 * note then leaves. Taken in with the vault open, the unlock opens it first,
 * while that key is in hand, and it goes under the note's new epoch.
 */

const NOTE = "n1";
const BEFORE = "元の文";
const TYPED = "、オフラインで書き足した文";

const textOf = (doc: Y.Doc) => doc.getText("t").toString();

type UpdateOp = {
  kind: "update";
  opId: string;
  noteId: string;
  keyEpoch: number;
  payload: ArrayBuffer;
  iv?: ArrayBuffer;
};

const WAIT = { timeout: 10_000 };
const engines: SyncEngine[] = [];
let before: Uint8Array;
let locked: Note;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  (await prepareVault("パスワード", FAST_ARGON)).adopt();

  const doc = new Y.Doc();
  doc.getText("t").insert(0, BEFORE);
  before = Y.encodeStateAsUpdate(doc);
  doc.destroy();

  // Locked at epoch 1, all of it here, sealed.
  const { key, wrapped } = await vault.createNoteKey(NOTE, 1);
  locked = {
    noteId: NOTE,
    folderId: null,
    kind: "note",
    title: null,
    preview: null,
    pinned: false,
    sortKey: "a",
    locked: true,
    keyEpoch: 1,
    wrappedKey: wrapped,
    lockOrigin: "note",
    deletedAt: null,
    purged: false,
    lastUpdateSeq: 1,
    snapshotSeq: 1,
    ts: { title: zero, preview: zero, place: zero, pin: zero, trash: zero, lock: zero },
    seq: 1,
    updatedAt: 0,
  };
  await db().notes.put(locked);
  const sealed = await seal(key, before, ctx.yjsSnapshot(NOTE, 1));
  await db().snapshots.put({
    noteId: NOTE,
    data: sealed.ct,
    iv: sealed.iv,
    keyEpoch: 1,
    throughSeq: 1,
  });
  await db().bodies.put({ noteId: NOTE, throughSeq: 1, keyEpoch: 1, text: BEFORE, updatedAt: 0 });
});

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vault.lock();
  vi.restoreAllMocks();
});

/** The server, holding the note unlocked at epoch 2: it refuses anything under another. */
function serverUnlockedAt2() {
  const accepted: UpdateOp[] = [];
  const server = fakeConvex({
    "sync:push": (args) => ({
      serverTime: Date.now(),
      activePeers: 0,
      shouldCompact: [],
      results: (args.ops as UpdateOp[]).map((op) => {
        if (op.kind !== "update") return { opId: op.opId, status: "ok" };
        if (op.keyEpoch !== 2) {
          return { opId: op.opId, status: "rejected", reason: "epochMismatch" };
        }
        if (op.iv) return { opId: op.opId, status: "rejected", reason: "ciphertextIntoPlainNote" };
        accepted.push(op);
        return { opId: op.opId, status: "ok" };
      }),
    }),
    "notes:getBodies": (args) => ({
      bodies: (args.items as { noteId: string; haveThroughSeq: number }[]).map((item) => ({
        noteId: item.noteId,
        keyEpoch: 2,
        lastUpdateSeq: 1,
        snapshot:
          item.haveThroughSeq < 1
            ? { coversThroughSeq: 1, size: before.byteLength, payload: toArrayBuffer(before) }
            : null,
        updates: [],
      })),
      truncated: false,
    }),
  });
  const onServer = () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, before);
    for (const op of accepted) Y.applyUpdate(doc, new Uint8Array(op.payload));
    const text = textOf(doc);
    doc.destroy();
    return text;
  };
  return { client: server.client, accepted, onServer };
}

async function startEngine(client: ConvexReactClient): Promise<SyncEngine> {
  const engine = new SyncEngine({
    ...client,
    watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => {} }),
  } as unknown as ConvexReactClient);
  engines.push(engine);
  await engine.start("me");
  return engine;
}

/** The unlock, as a pull brings it, taken (proven). */
const unlockPulled = () =>
  applyBatch(
    {
      headSeq: 5,
      cursor: 5,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [
        {
          ...locked,
          locked: false,
          keyEpoch: 2,
          wrappedKey: undefined,
          lockOrigin: undefined,
          title: "メモ",
          ts: { ...locked.ts, lock: { t: Date.now(), d: "elsewhere" } },
          seq: 5,
        },
      ],
      updates: [],
      snapshots: [],
      attachments: [],
    } as never,
    new Set([NOTE]),
  );

test("typed offline in a note locked here, unlocked elsewhere before it went: not lost, sent under the new epoch", async () => {
  const doc = await acquireDoc(NOTE);
  doc.getText("t").insert(BEFORE.length, TYPED);
  await flushDoc(NOTE);
  await releaseDoc(NOTE);
  const typed = await db()
    .updates.filter((u) => u.pushed === 0)
    .toArray();
  expect(typed.length).toBeGreaterThan(0);
  expect(typed.every((u) => u.iv && u.keyEpoch === 1)).toBe(true);

  await unlockPulled();
  expect((await db().notes.get(NOTE))!.locked).toBe(false);

  const server = serverUnlockedAt2();
  const engine = await startEngine(server.client);
  await vi.waitFor(async () => {
    expect(
      await db()
        .updates.filter((u) => u.pushed === 0 && u.keyEpoch !== 2)
        .count(),
    ).toBe(0);
    expect(await db().outbox.count()).toBe(0);
    expect(engine.current.pending).toBe(0);
  }, WAIT);
  expect(server.onServer()).toBe(BEFORE + TYPED);
  expect(await withDetachedDoc(NOTE, textOf)).toBe(BEFORE + TYPED);
});

test("with the vault closed, the unlock is held: nothing typed is let go", async () => {
  const doc = await acquireDoc(NOTE);
  doc.getText("t").insert(BEFORE.length, TYPED);
  await flushDoc(NOTE);
  await releaseDoc(NOTE);
  const typed = await db()
    .updates.filter((u) => u.pushed === 0)
    .count();
  vault.lock();

  // Not proven here (the vault is closed): as a pull brings it, not taken.
  await applyBatch({
    headSeq: 5,
    cursor: 5,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [{ ...locked, locked: false, keyEpoch: 2, wrappedKey: undefined, seq: 5 }],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
  const note = (await db().notes.get(NOTE))!;
  expect(note.locked).toBe(true);
  expect(note.keyEpoch).toBe(1);
  expect(
    await db()
      .updates.filter((u) => u.pushed === 0 && !!u.iv)
      .count(),
  ).toBe(typed);
});
