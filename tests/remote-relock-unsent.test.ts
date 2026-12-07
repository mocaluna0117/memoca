import "fake-indexeddb/auto";
import type { ConvexReactClient } from "convex/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { open, seal } from "@/lib/crypto/primitives";
import { prepareVault, unlockWithPassword, vault } from "@/lib/crypto/vault";
import { db, getMeta, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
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
 * What this device typed offline into a locked note, sealed under its key,
 * as the note was unlocked and locked again elsewhere meanwhile (its epoch
 * moved on, the key it was sealed under left with it): opened with the key
 * it was sealed under, kept for it (sync/apply keepLeftKey), and sent again
 * under the new one (sync/engine rebaseNote), never dropped.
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
let prepared: Awaited<ReturnType<typeof prepareVault>>;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  prepared = await prepareVault("パスワード", FAST_ARGON);
  prepared.adopt();
  const doc = new Y.Doc();
  doc.getText("t").insert(0, BEFORE);
  before = Y.encodeStateAsUpdate(doc);
  doc.destroy();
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

async function startEngine(client: ConvexReactClient): Promise<SyncEngine> {
  const engine = new SyncEngine({
    ...client,
    watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => {} }),
  } as unknown as ConvexReactClient);
  engines.push(engine);
  await engine.start("me");
  return engine;
}

test("typed offline in a locked note, unlocked and locked again elsewhere meanwhile: sent under the new key", async () => {
  // Typed here, offline, the vault open: sealed under epoch 1, not sent.
  const doc = await acquireDoc(NOTE);
  doc.getText("t").insert(BEFORE.length, TYPED);
  await flushDoc(NOTE);
  await releaseDoc(NOTE);
  expect(
    await db()
      .updates.filter((u) => u.pushed === 0 && !!u.iv && u.keyEpoch === 1)
      .count(),
  ).toBeGreaterThan(0);

  // Meanwhile, on another device: unlocked (epoch 2), then locked again
  // (epoch 3, a new key from this vault). Back online, the pull has the
  // note's row as it is now.
  const k3 = await vault.createNoteKey(NOTE, 3);
  await applyBatch({
    headSeq: 9,
    cursor: 9,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [
      {
        ...locked,
        keyEpoch: 3,
        wrappedKey: k3.wrapped,
        lastUpdateSeq: 1,
        snapshotSeq: 1,
        ts: { ...locked.ts, lock: { t: Date.now(), d: "elsewhere" } },
        seq: 9,
      },
    ],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
  expect((await db().notes.get(NOTE))!.keyEpoch).toBe(3);

  // The server as it is: the note at epoch 3, its body sealed under k3.
  const sealed3 = await seal(k3.key, before, ctx.yjsSnapshot(NOTE, 3));
  const accepted: UpdateOp[] = [];
  const server = fakeConvex({
    "sync:push": (args) => ({
      serverTime: Date.now(),
      activePeers: 0,
      shouldCompact: [],
      results: (args.ops as UpdateOp[]).map((op) => {
        if (op.kind !== "update") return { opId: op.opId, status: "ok" };
        if (op.keyEpoch !== 3)
          return { opId: op.opId, status: "rejected", reason: "epochMismatch" };
        accepted.push(op);
        return { opId: op.opId, status: "ok" };
      }),
    }),
    "notes:getBodies": (args) => ({
      bodies: (args.items as { noteId: string; haveThroughSeq: number }[]).map((item) => ({
        noteId: item.noteId,
        keyEpoch: 3,
        lastUpdateSeq: 1,
        snapshot: {
          coversThroughSeq: 1,
          size: sealed3.ct.byteLength,
          payload: toArrayBuffer(sealed3.ct),
          iv: toArrayBuffer(sealed3.iv),
        },
        updates: [],
      })),
      truncated: false,
    }),
  });
  await startEngine(server.client);
  await vi.waitFor(async () => {
    expect(await serverText(accepted, k3.key)).toBe(BEFORE + TYPED);
  }, WAIT);
  expect(await withDetachedDoc(NOTE, textOf)).toBe(BEFORE + TYPED);
  expect(await getMeta(META.leftKeys, {})).toEqual({});
});

test("with the vault closed, what was typed waits for it, and goes once it is opened", async () => {
  // Typed here, offline, the vault open: sealed under epoch 1, not sent.
  const doc = await acquireDoc(NOTE);
  doc.getText("t").insert(BEFORE.length, TYPED);
  await flushDoc(NOTE);
  await releaseDoc(NOTE);
  expect(
    await db()
      .updates.filter((u) => u.pushed === 0 && !!u.iv && u.keyEpoch === 1)
      .count(),
  ).toBeGreaterThan(0);

  // Meanwhile, on another device: unlocked (epoch 2), then locked again
  // (epoch 3, a new key from this vault). Back online, the pull has the
  // note's row as it is now.
  const k3 = await vault.createNoteKey(NOTE, 3);
  await applyBatch({
    headSeq: 9,
    cursor: 9,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [
      {
        ...locked,
        keyEpoch: 3,
        wrappedKey: k3.wrapped,
        lastUpdateSeq: 1,
        snapshotSeq: 1,
        ts: { ...locked.ts, lock: { t: Date.now(), d: "elsewhere" } },
        seq: 9,
      },
    ],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
  expect((await db().notes.get(NOTE))!.keyEpoch).toBe(3);
  vault.lock();

  // The server as it is: the note at epoch 3, its body sealed under k3.
  const sealed3 = await seal(k3.key, before, ctx.yjsSnapshot(NOTE, 3));
  const accepted: UpdateOp[] = [];
  const server = fakeConvex({
    "sync:push": (args) => ({
      serverTime: Date.now(),
      activePeers: 0,
      shouldCompact: [],
      results: (args.ops as UpdateOp[]).map((op) => {
        if (op.kind !== "update") return { opId: op.opId, status: "ok" };
        if (op.keyEpoch !== 3)
          return { opId: op.opId, status: "rejected", reason: "epochMismatch" };
        accepted.push(op);
        return { opId: op.opId, status: "ok" };
      }),
    }),
    "notes:getBodies": (args) => ({
      bodies: (args.items as { noteId: string; haveThroughSeq: number }[]).map((item) => ({
        noteId: item.noteId,
        keyEpoch: 3,
        lastUpdateSeq: 1,
        snapshot: {
          coversThroughSeq: 1,
          size: sealed3.ct.byteLength,
          payload: toArrayBuffer(sealed3.ct),
          iv: toArrayBuffer(sealed3.iv),
        },
        updates: [],
      })),
      truncated: false,
    }),
  });
  const engine = await startEngine(server.client);
  await engine.fetchBodies([NOTE]).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(accepted).toHaveLength(0);
  expect(
    await db()
      .updates.filter((u) => u.pushed === 0 && !!u.iv && u.keyEpoch === 1)
      .count(),
  ).toBeGreaterThan(0);
  await unlockWithPassword({ ...prepared.record, passkeys: [], version: 1 } as never, "パスワード");
  await vi.waitFor(async () => {
    await (engine as unknown as { drain(): Promise<void> }).drain();
    expect(await serverText(accepted, k3.key)).toBe(BEFORE + TYPED);
  }, WAIT);
});

async function serverText(accepted: UpdateOp[], key: CryptoKey): Promise<string> {
  const onServer = new Y.Doc();
  Y.applyUpdate(onServer, before);
  for (const op of accepted) {
    Y.applyUpdate(
      onServer,
      await open(key, new Uint8Array(op.payload), new Uint8Array(op.iv!), ctx.yjsUpdate(NOTE, 3)),
    );
  }
  return textOf(onServer);
}

test("a note deleted for good lets go of the keys kept of epochs it left", async () => {
  await setMeta(META.leftKeys, {
    [NOTE]: { 1: locked.wrappedKey! },
    other: { 2: locked.wrappedKey! },
  });
  await applyBatch({
    headSeq: 9,
    cursor: 9,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [{ ...locked, purged: true, seq: 9 }],
    updates: [],
    snapshots: [],
    attachments: [],
  } as never);
  expect(Object.keys(await getMeta<Record<string, unknown>>(META.leftKeys, {}))).toEqual(["other"]);
});
