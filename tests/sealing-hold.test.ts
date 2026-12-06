import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { ctx } from "@/lib/crypto/context";
import { importAesKey, open, randomBytes, seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { toArrayBuffer } from "@/lib/bytes";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import {
  acquireDoc,
  applyRemote,
  flushDoc,
  releaseDoc,
  reloadDoc,
  withDocFromStorage,
} from "@/lib/sync/docs";
import { SyncEngine } from "@/lib/sync/engine";
import { createNote } from "@/lib/sync/mutations";
import { enqueue } from "@/lib/sync/outbox";
import { holdWhileSealing, sealingNotes } from "@/lib/sync/sealing-hold";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { lockNote } from "@/lib/vault/actions";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * While this device locks a note, what the server sends for it stays stored
 * and out of every open document, until the lock is through or not
 * (sync/sealing-hold): once it is, nothing the sealed version leaves out is
 * read with the note, and what is typed next to it would never be read again.
 */

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  (await prepareVault("パスワード", FAST_ARGON)).adopt();
});

afterEach(() => vault.lock());

const lineOf = (doc: Y.Doc) => {
  const group = doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
  const container = group.get(0) as Y.XmlElement;
  return (container.get(0) as Y.XmlElement).get(0) as Y.XmlText;
};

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

/** The server's edit on the note as stored: `add` at the end of its line, and `drop` letters taken off the end after. */
async function serversEdit(noteId: string, add: string, drop = 0) {
  const forged = new Y.Doc();
  forged.clientID = 0xfffffffe;
  Y.applyUpdate(forged, await withDocFromStorage(noteId, (doc) => Y.encodeStateAsUpdate(doc)));
  const before = Y.encodeStateVector(forged);
  lineOf(forged).insert(lineOf(forged).length, add);
  if (drop > 0) lineOf(forged).delete(lineOf(forged).length - drop, drop);
  return Y.encodeStateAsUpdate(forged, before);
}

/** The engine taking in an update of the note from the server, as the next after what this device has. */
async function received(engine: SyncEngine, noteId: string, update: Uint8Array) {
  const note = (await db().notes.get(noteId))!;
  await (engine as unknown as { receive(batch: unknown): Promise<void> }).receive({
    headSeq: 99,
    cursor: 99,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [],
    updates: [
      {
        noteId,
        opId: `server-${note.lastUpdateSeq + 1}`,
        deviceId: "elsewhere",
        keyEpoch: note.keyEpoch,
        payload: toArrayBuffer(update),
        seq: note.lastUpdateSeq + 1,
        at: Date.now(),
      },
    ],
    snapshots: [],
    attachments: [],
  });
}

function engineOn(client: ReturnType<typeof fakeConvex>["client"]) {
  const engine = new SyncEngine(client);
  (engine as unknown as { stopped: boolean }).stopped = false;
  return engine;
}

const stored = (noteId: string) =>
  withDocFromStorage(noteId, (doc) => doc.getXmlFragment(FRAGMENT).toString());

test("what the server sends while a note is locked here stays out of the open document, and what is typed after is stored", async () => {
  const noteId = await noteWith("暗証番号 1234");
  // A letter at the end of the line, taken out again: typed at the end, the
  // next letters would come after it.
  const injected = await serversEdit(noteId, "X", 1);
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": async () => {
      await received(engine, noteId, injected);
      return { status: "ok" };
    },
  });
  const engine = engineOn(server.client);
  const doc = await acquireDoc(noteId);
  try {
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
    expect((await db().notes.get(noteId))!.locked).toBe(true);
    lineOf(doc).insert(lineOf(doc).length, " 追記A");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText("追記B")]);
    const container = new Y.XmlElement("blockContainer");
    container.insert(0, [para]);
    (doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).push([container]);
    await flushDoc(noteId);
  } finally {
    await releaseDoc(noteId);
  }
  const text = await stored(noteId);
  expect(text).toContain("暗証番号 1234 追記A");
  expect(text).toContain("追記B");
  expect(await sealingNotes()).toEqual(new Map());
});

test("a lock that does not go through takes in what came for the note meanwhile", async () => {
  const noteId = await noteWith("振込先");
  const injected = await serversEdit(noteId, " 別の端末");
  let during = "";
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": async () => {
      await received(engine, noteId, injected);
      during = lineOf(doc).toString();
      return { status: "behind" };
    },
  });
  const engine = engineOn(server.client);
  const doc = await acquireDoc(noteId);
  try {
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "failed" });
    expect(during).toBe("振込先");
    expect(lineOf(doc).toString()).toBe("振込先 別の端末");
  } finally {
    await releaseDoc(noteId);
  }
  expect(await stored(noteId)).toContain("振込先 別の端末");
});

test("what came for the note after the lock first read it, before it was held, has the lock wait for the next round", async () => {
  const noteId = await noteWith("口座");
  const injected = await serversEdit(noteId, " 先に来た");
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": () => ({ status: "ok" }),
  });
  const engine = engineOn(server.client);
  const makeKey = vault.createNoteKey.bind(vault);
  const spy = vi.spyOn(vault, "createNoteKey").mockImplementationOnce(async (...args) => {
    await received(engine, noteId, injected);
    return makeKey(...args);
  });
  const doc = await acquireDoc(noteId);
  try {
    expect(await lockNote(server.client, noteId)).toMatchObject({
      status: "skipped",
      reason: "behind",
    });
    expect(lineOf(doc).toString()).toBe("口座 先に来た");
  } finally {
    spy.mockRestore();
    await releaseDoc(noteId);
  }
  expect(server.callsTo("vault:lockNote")).toHaveLength(0);
  expect((await db().notes.get(noteId))!.locked).toBe(false);
});

test("while a note is locked here, a document opened, compaction and a reload leave out what the server sent", async () => {
  const noteId = await noteWith("口座番号");
  const injected = await serversEdit(noteId, " 差し込み");
  const rewritten = new Y.Doc();
  rewritten.clientID = 0xfffffffd;
  Y.applyUpdate(rewritten, await withDocFromStorage(noteId, (doc) => Y.encodeStateAsUpdate(doc)));
  lineOf(rewritten).insert(lineOf(rewritten).length, " 書き換え");
  const seen: Record<string, unknown> = {};
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": async () => {
      await received(engine, noteId, injected);
      seen.stored = await withDocFromStorage(noteId, (other) => lineOf(other).toString());
      seen.compacted = await engine.compact(noteId);
      // The note's body as the server would have it fetched, in place of what is stored.
      const note = (await db().notes.get(noteId))!;
      await db().snapshots.put({
        noteId,
        data: Y.encodeStateAsUpdate(rewritten),
        keyEpoch: note.keyEpoch,
        throughSeq: note.lastUpdateSeq,
      });
      await reloadDoc(noteId);
      seen.open = lineOf(doc).toString();
      seen.held = await sealingNotes();
      return { status: "ok" };
    },
  });
  const engine = engineOn(server.client);
  const since = (await db().notes.get(noteId))!.lastUpdateSeq;
  const doc = await acquireDoc(noteId);
  try {
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  } finally {
    await releaseDoc(noteId);
  }
  expect(seen).toEqual({
    open: "口座番号",
    stored: "口座番号",
    compacted: false,
    held: new Map([[noteId, since]]),
  });
  expect(server.callsTo("notes:compact")).toHaveLength(0);
  const text = await stored(noteId);
  expect(text).not.toContain("差し込み");
  expect(text).not.toContain("書き換え");
});

test("what is typed while a note is locked here is sent once the lock lets go, not before", async () => {
  const noteId = await noteWith("メモ");
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "sync:push": () => ({ serverTime: Date.now(), results: [], activePeers: 0, shouldCompact: [] }),
    "vault:lockNote": async () => {
      lineOf(doc).insert(lineOf(doc).length, "、ロック中に書いた");
      await flushDoc(noteId);
      await (engine as unknown as { drain(): Promise<void> }).drain();
      return { status: "ok" };
    },
  });
  const engine = engineOn(server.client);
  (engine as unknown as { leader: boolean }).leader = true;
  const doc = await acquireDoc(noteId);
  try {
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  } finally {
    await releaseDoc(noteId);
  }
  const edits = server
    .callsTo("sync:push")
    .flatMap((call) => (call.args as { ops: { kind: string }[] }).ops)
    .filter((op) => op.kind === "update");
  expect(edits).toHaveLength(0);
  const waiting = await db()
    .outbox.filter((entry) => entry.entityId === noteId)
    .toArray();
  expect(waiting.filter((entry) => entry.kind === "update")).toHaveLength(1);
  expect(await stored(noteId)).toContain("メモ、ロック中に書いた");
});

test("what is typed as a note is locked here reaches the server only sealed under its new key", async () => {
  const noteId = await noteWith("メモ");
  const epoch = (await db().notes.get(noteId))!.keyEpoch + 1;
  type Op = {
    opId: string;
    kind: string;
    keyEpoch?: number;
    iv?: ArrayBuffer;
    payload?: ArrayBuffer;
  };
  const pushed: Op[] = [];
  const lock: { args?: Record<string, unknown> } = {};
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "sync:push": (args) => {
      const ops = args.ops as Op[];
      pushed.push(...ops);
      return {
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: ops.map((op) =>
          op.kind === "update" && op.keyEpoch !== epoch
            ? { opId: op.opId, status: "rejected", reason: "epochMismatch" }
            : { opId: op.opId, status: "ok" },
        ),
      };
    },
    "vault:lockNote": async (args) => {
      lock.args = args;
      lineOf(doc).insert(lineOf(doc).length, "、ロック中に書いた");
      await flushDoc(noteId);
      return { status: "ok" };
    },
    "notes:getBodies": () => {
      const sealed = lock.args!.snapshot as { payload: ArrayBuffer; iv: ArrayBuffer; size: number };
      const covers = lock.args!.coversThroughSeq as number;
      return {
        truncated: false,
        bodies: [
          {
            noteId,
            keyEpoch: epoch,
            lastUpdateSeq: covers,
            snapshot: { coversThroughSeq: covers, ...sealed },
            updates: [],
          },
        ],
      };
    },
  });
  const engine = engineOn(server.client);
  (engine as unknown as { leader: boolean }).leader = true;
  const doc = await acquireDoc(noteId);
  try {
    // Typed, not stored yet: stored, and sealed, as the lock goes on.
    lineOf(doc).insert(lineOf(doc).length, "、前に書いた");
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  } finally {
    await releaseDoc(noteId);
  }
  // Put whole: updated in place, the test database gives the row's key back as an object.
  const wrappedKey = lock.args!.wrappedKey as { ct: ArrayBuffer; iv: ArrayBuffer };
  await db().notes.put({ ...(await db().notes.get(noteId))!, wrappedKey });
  const drain = () => (engine as unknown as { drain(): Promise<void> }).drain();
  await drain();
  await drain();

  const edits = pushed.filter((op) => op.kind === "update");
  expect(edits.length).toBeGreaterThan(0);
  expect(edits.filter((op) => !op.iv || op.keyEpoch !== epoch)).toEqual([]);
  // Read as the note's other devices would: the sealed version and the edits.
  const key = await vault.noteKey(noteId, epoch, wrappedKey);
  const sealed = lock.args!.snapshot as { payload: ArrayBuffer; iv: ArrayBuffer };
  const read = new Y.Doc();
  Y.applyUpdate(
    read,
    await open(
      key,
      new Uint8Array(sealed.payload),
      new Uint8Array(sealed.iv),
      ctx.yjsSnapshot(noteId, epoch),
    ),
  );
  for (const op of edits) {
    Y.applyUpdate(
      read,
      await open(
        key,
        new Uint8Array(op.payload!),
        new Uint8Array(op.iv!),
        ctx.yjsUpdate(noteId, epoch),
      ),
    );
  }
  expect(read.getXmlFragment(FRAGMENT).toString()).toContain("メモ、前に書いた、ロック中に書いた");
  // Nothing left to send, nor stored here unsealed (what was sent waits for
  // the pull to bring it back).
  expect(
    await db()
      .outbox.filter((entry) => entry.entityId === noteId && entry.kind === "update")
      .count(),
  ).toBe(0);
  const unsent = await db()
    .updates.where("noteId")
    .equals(noteId)
    .filter((row) => row.pushed === 0)
    .toArray();
  expect(unsent.filter((row) => !row.iv || row.keyEpoch !== epoch)).toEqual([]);

  // An unsealed edit of the note under the epoch it is locked at, from
  // wherever it came: sealed and sent all the same, not kept as it is.
  const stray = new Y.Doc();
  Y.applyUpdate(stray, await withDocFromStorage(noteId, (d) => Y.encodeStateAsUpdate(d)));
  const sv = Y.encodeStateVector(stray);
  lineOf(stray).insert(lineOf(stray).length, "、同じ世代");
  const update = Y.encodeStateAsUpdate(stray, sv);
  await db().updates.add({
    noteId,
    seq: null,
    opId: "same-epoch",
    keyEpoch: epoch,
    data: update,
    pushed: 0,
    createdAt: Date.now(),
  });
  await enqueue({
    opId: "same-epoch",
    kind: "update",
    entityId: noteId,
    payload: { kind: "update", noteId, keyEpoch: epoch, payload: toArrayBuffer(update) },
  });
  pushed.length = 0;
  await drain();
  await drain();
  expect(pushed.filter((op) => op.kind === "update" && !op.iv)).toEqual([]);
  expect(
    await db()
      .updates.where("noteId")
      .equals(noteId)
      .filter((row) => row.pushed === 0 && !row.iv)
      .count(),
  ).toBe(0);
});

test("a note's body from the server is taken when what is stored here also waits on what never came", async () => {
  const noteId = await noteWith("一行目");
  const before = await withDocFromStorage(noteId, (doc) => Y.encodeStateAsUpdate(doc));
  const doc = await acquireDoc(noteId);
  try {
    lineOf(doc).insert(lineOf(doc).length, "、二行目");
    await flushDoc(noteId);
  } finally {
    await releaseDoc(noteId);
  }
  // A deletion of what this device never had, from the server: it waits,
  // stored with the rest.
  const other = new Y.Doc();
  other.clientID = 0xabcdef;
  other.getText("elsewhere").insert(0, "x");
  other.getText("elsewhere").delete(0, 1);
  const deletion = Y.encodeStateAsUpdate(other, Y.encodeStateVector(other));
  const note = (await db().notes.get(noteId))!;
  let seq = note.lastUpdateSeq;
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    if (row.pushed === 1) continue;
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  seq += 1;
  await db().updates.add({
    noteId,
    seq,
    opId: "server-deletion",
    keyEpoch: note.keyEpoch,
    data: deletion,
    pushed: 1,
    createdAt: Date.now(),
  });
  await db().notes.put({ ...note, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  const bodyOf = (state: Uint8Array) => ({
    noteId,
    keyEpoch: note.keyEpoch,
    snapshot: { payload: toArrayBuffer(state), coversThroughSeq: seq },
    updates: [],
  });
  const served: { body?: unknown } = {};
  const server = fakeConvex({
    "notes:getBodies": () => ({ truncated: false, bodies: [served.body] }),
  });
  const engine = engineOn(server.client);

  // As it was before the second part: still not taken.
  served.body = bodyOf(before);
  await engine.fetchBodies([noteId]);
  expect(await db().snapshots.get(noteId)).toBeUndefined();

  // All of it, as another device compacting the note has it: taken.
  served.body = bodyOf(await withDocFromStorage(noteId, (d) => Y.encodeStateAsUpdate(d)));
  await engine.fetchBodies([noteId]);
  expect((await db().snapshots.get(noteId))?.throughSeq).toBe(seq);
  expect(await stored(noteId)).toContain("一行目、二行目");
});

test("a note's body from the server is taken only if it holds what is stored here", async () => {
  const noteId = await noteWith("一行目");
  const before = await withDocFromStorage(noteId, (doc) => Y.encodeStateAsUpdate(doc));
  const doc = await acquireDoc(noteId);
  try {
    lineOf(doc).insert(lineOf(doc).length, "、二行目");
    await flushDoc(noteId);
  } finally {
    await releaseDoc(noteId);
  }
  const note = (await db().notes.get(noteId))!;
  let seq = note.lastUpdateSeq;
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    if (row.pushed === 1) continue;
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  await db().notes.put({ ...note, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  const bodyOf = (state: Uint8Array) => ({
    noteId,
    keyEpoch: note.keyEpoch,
    snapshot: { payload: toArrayBuffer(state), coversThroughSeq: seq },
    updates: [],
  });
  const served: { body?: unknown } = {};
  const server = fakeConvex({
    "notes:getBodies": () => ({ truncated: false, bodies: [served.body] }),
  });
  const engine = engineOn(server.client);

  // As it was before the second part, said to reach as far as it does now.
  served.body = bodyOf(before);
  await engine.fetchBodies([noteId]);
  expect(await db().snapshots.get(noteId)).toBeUndefined();
  expect(await stored(noteId)).toContain("一行目、二行目");

  // All of it: taken.
  served.body = bodyOf(await withDocFromStorage(noteId, (d) => Y.encodeStateAsUpdate(d)));
  await engine.fetchBodies([noteId]);
  expect((await db().snapshots.get(noteId))?.throughSeq).toBe(seq);
  expect(await stored(noteId)).toContain("一行目、二行目");
});

test("a note's body that comes while the note is locked here waits", async () => {
  const noteId = await noteWith("口座");
  const whole = await withDocFromStorage(noteId, (doc) => Y.encodeStateAsUpdate(doc));
  const note = (await db().notes.get(noteId))!;
  const server = fakeConvex({
    "notes:getBodies": () => ({
      truncated: false,
      bodies: [
        {
          noteId,
          keyEpoch: note.keyEpoch,
          snapshot: { payload: toArrayBuffer(whole), coversThroughSeq: note.lastUpdateSeq },
          updates: [],
        },
      ],
    }),
  });
  const engine = engineOn(server.client);
  await holdWhileSealing(noteId, note.lastUpdateSeq, () => engine.fetchBodies([noteId]));
  expect(await db().snapshots.get(noteId)).toBeUndefined();
  await engine.fetchBodies([noteId]);
  expect(await db().snapshots.get(noteId)).toBeDefined();
});

test("a note whose open document shows what storage does not hold is not locked", async () => {
  const noteId = await noteWith("口座");
  const shownOnly = await serversEdit(noteId, " 表示だけ");
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": () => ({ status: "ok" }),
  });
  await acquireDoc(noteId);
  try {
    applyRemote(noteId, shownOnly);
    expect(await lockNote(server.client, noteId)).toMatchObject({
      status: "skipped",
      reason: "behind",
    });
  } finally {
    await releaseDoc(noteId);
  }
  expect(server.callsTo("vault:lockNote")).toHaveLength(0);
  expect((await db().notes.get(noteId))!.locked).toBe(false);
});

test("a lock that does not go through leaves no key behind for the note: another device's lock at that epoch is read", async () => {
  const noteId = await noteWith("口座");
  const shownOnly = await serversEdit(noteId, " 表示だけ");
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": () => ({ status: "ok" }),
  });
  await acquireDoc(noteId);
  try {
    applyRemote(noteId, shownOnly);
    expect(await lockNote(server.client, noteId)).toMatchObject({ reason: "behind" });
  } finally {
    await releaseDoc(noteId);
  }
  // Another device locks the note at the epoch this one tried.
  const epoch = (await db().notes.get(noteId))!.keyEpoch + 1;
  const vaultKey = (vault as unknown as { key: CryptoKey }).key;
  const raw = randomBytes(32);
  const theirs = await importAesKey(raw);
  const wrapped = await seal(vaultKey, raw, ctx.noteKeyWrap(noteId, epoch));
  const sealed = await seal(
    theirs,
    new TextEncoder().encode("封印"),
    ctx.yjsSnapshot(noteId, epoch),
  );
  const key = await vault.noteKey(noteId, epoch, {
    ct: toArrayBuffer(wrapped.ct),
    iv: toArrayBuffer(wrapped.iv),
  });
  const opened = await open(key, sealed.ct, sealed.iv, ctx.yjsSnapshot(noteId, epoch));
  expect(new TextDecoder().decode(opened)).toBe("封印");
});

test("a note's key opened from one wrapped key is not given for another at the same epoch", async () => {
  const noteId = "note-two-wraps";
  const epoch = 3;
  const vaultKey = (vault as unknown as { key: CryptoKey }).key;
  const wrap = async () => {
    const raw = randomBytes(32);
    const key = await importAesKey(raw);
    const wrapped = await seal(vaultKey, raw, ctx.noteKeyWrap(noteId, epoch));
    return { key, wrapped: { ct: toArrayBuffer(wrapped.ct), iv: toArrayBuffer(wrapped.iv) } };
  };
  const readsWith = async (key: CryptoKey, made: CryptoKey) => {
    const sealed = await seal(
      made,
      new TextEncoder().encode("封印"),
      ctx.yjsSnapshot(noteId, epoch),
    );
    const opened = await open(key, sealed.ct, sealed.iv, ctx.yjsSnapshot(noteId, epoch));
    return new TextDecoder().decode(opened);
  };
  const first = await wrap();
  const second = await wrap();
  await vault.noteKey(noteId, epoch, first.wrapped);
  expect(await readsWith(await vault.noteKey(noteId, epoch, second.wrapped), second.key)).toBe(
    "封印",
  );
  expect(await readsWith(await vault.noteKey(noteId, epoch, first.wrapped), first.key)).toBe(
    "封印",
  );
});

test("what is typed in the open note as it is locked does not hold the lock up", async () => {
  const noteId = await noteWith("口座");
  const server = fakeConvex({
    "attachments:urls": () => ({}),
    "vault:lockNote": () => ({ status: "ok" }),
  });
  const doc = await acquireDoc(noteId);
  try {
    // Typed, not stored yet.
    lineOf(doc).insert(lineOf(doc).length, "、追記");
    expect(await lockNote(server.client, noteId)).toMatchObject({ status: "ok" });
  } finally {
    await releaseDoc(noteId);
  }
  expect(await stored(noteId)).toContain("口座、追記");
});

test("a note held in one window is held in every window of the app", async () => {
  // The browser's Web Locks, as every window of the app sees them.
  const held = new Set<string>();
  const locks = {
    request: async (name: string, _options: unknown, run: () => Promise<unknown>) => {
      held.add(name);
      try {
        return await run();
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name, mode: "shared" })) }),
  };
  vi.stubGlobal("navigator", { ...navigator, locks });
  try {
    vi.resetModules();
    const here = await import("@/lib/sync/sealing-hold");
    vi.resetModules();
    const elsewhere = await import("@/lib/sync/sealing-hold");
    expect(here).not.toBe(elsewhere);
    let seen: Map<string, number> | undefined;
    await here.holdWhileSealing("note:with:colons", 7, async () => {
      seen = await elsewhere.sealingNotes();
    });
    expect(seen).toEqual(new Map([["note:with:colons", 7]]));
    expect(await elsewhere.sealingNotes()).toEqual(new Map());
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
