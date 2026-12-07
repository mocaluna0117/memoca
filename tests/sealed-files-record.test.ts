import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { open, seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { applyBatch } from "@/lib/sync/apply";
import { SyncEngine } from "@/lib/sync/engine";
import { META } from "@/lib/db/meta";
import {
  loadAttachmentBlob,
  resolveAttachment,
  revokeResolvedUrls,
  stageUpload,
} from "@/lib/media/attachments";
import { forgetRelockState, relockCopies } from "@/lib/media/relock-copies";
import { refFor } from "@/lib/media/ref";
import { acquireDoc, applyRemote, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT, attachmentRefs } from "@/lib/sync/ydoc";
import type { Attachment } from "@/lib/types";
import { lockNote } from "@/lib/vault/actions";
import {
  fetchLockedNotesBehind,
  forgetSealedIndex,
  indexSealedFiles,
} from "@/lib/vault/record-writes";
import {
  LOCK_RECORD,
  addSealedFiles,
  forgetAllSealedFiles,
  recordKeyOf,
  sealFiles,
  sealedFileOwners,
  sealedFilesIn,
  sealedFilesSaid,
} from "@/lib/vault/sealed-record";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A locked note's sealed record names its own files (vault/sealed-record):
 * those are shown, and taken for the note's own, only from rows sealed with
 * the vault, whatever note a row says it is for, and on a device that has
 * never seen them otherwise.
 */

const UPLOAD = "https://upload.test/u";
const made = new Map<string, Blob>();
let nextUrl = 0;
const storage = new Map<string, ArrayBuffer>();
const posted: ArrayBuffer[] = [];

beforeEach(async () => {
  await resetLocalData();
  forgetRelockState();
  forgetAllSealedFiles();
  await forgetSealedIndex();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  storage.clear();
  posted.length = 0;
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:test/${nextUrl++}`;
    made.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === UPLOAD) {
        posted.push(await bytesOf(init?.body as Blob));
        return new Response(JSON.stringify({ storageId: `s${posted.length}` }));
      }
      const stored = storage.get(url);
      if (!stored) return new Response("missing", { status: 404 });
      return new Response(stored.slice(0));
    }),
  );
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
});

afterEach(() => {
  vault.lock();
  revokeResolvedUrls();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function bytesOf(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(blob);
  });
}

const text = async (blob: Blob) => new TextDecoder().decode(await bytesOf(blob));

function server() {
  return fakeConvex({
    "vault:lockNote": () => ({ status: "ok" }),
    "attachments:urls": (args: Record<string, unknown>) =>
      Object.fromEntries(
        (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
      ),
    "notes:snapshotUploadUrl": () => UPLOAD,
  });
}

/** Image blocks showing these files, written in the note's document. */
async function show(noteId: string, ...ids: string[]) {
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    for (const id of ids) {
      const container = new Y.XmlElement("blockContainer");
      const img = new Y.XmlElement("image");
      img.setAttribute("url", refFor(id));
      container.insert(0, [img]);
      group.push([container]);
    }
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
}

/** A note locked from the start, with a real key: one written in a locked folder. */
async function lockedNote() {
  const folderId = await createFolder({ parentId: null, name: "仕事" });
  await db().folders.update(folderId, { locked: true });
  return createNote({ folderId });
}

/** A file sealed with the vault, as the app seals one: its row as the server keeps it. */
async function sealedFile(
  attachmentId: string,
  noteId: string,
  content: string,
  sealedFor?: string,
) {
  const { key, wrapped } = await vault.createAttachmentKey(attachmentId);
  const body = await seal(key, new TextEncoder().encode(content), ctx.attachmentBody(attachmentId));
  const meta = await seal(
    key,
    new TextEncoder().encode(
      JSON.stringify({
        name: "image.png",
        mime: "image/png",
        ...(sealedFor ? { noteId: sealedFor } : {}),
      }),
    ),
    ctx.attachmentMeta(attachmentId),
  );
  storage.set(`https://storage.test/${attachmentId}`, toArrayBuffer(body.ct));
  const row: Attachment = {
    attachmentId,
    noteId,
    status: "committed",
    bytes: body.ct.byteLength,
    mime: null,
    name: null,
    locked: true,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
    wrappedKey: wrapped,
    contentIv: toArrayBuffer(body.iv),
    metaSealed: { ct: toArrayBuffer(meta.ct), iv: toArrayBuffer(meta.iv) },
  } as Attachment;
  await db().attachments.put(row);
  return row;
}

/** A plain file, its row as the server says. */
async function plainFile(attachmentId: string, noteId: string, content: string) {
  const bytes = new TextEncoder().encode(content);
  storage.set(`https://storage.test/${attachmentId}`, toArrayBuffer(bytes));
  await db().attachments.put({
    attachmentId,
    noteId,
    status: "committed",
    bytes: bytes.byteLength,
    mime: "image/png",
    name: "image.png",
    locked: false,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
  } as Attachment);
}

const keyOf = async (noteId: string) => recordKeyOf((await db().notes.get(noteId))!);
const recorded = async (noteId: string) => {
  const recordKey = await keyOf(noteId);
  return withDetachedDoc(noteId, (doc) => sealedFilesIn(doc, recordKey));
};
/** Writes in the note's record, as a device holding its key does, that files are its own. */
async function record(noteId: string, ...ids: string[]) {
  const sealed = await sealFiles(await keyOf(noteId), ids);
  const doc = await acquireDoc(noteId);
  addSealedFiles(doc, sealed);
  await flushDoc(noteId);
  await releaseDoc(noteId);
}

/** Everything of a note stored here taken as the server's, at the seqs after what its row says. */
async function receivedHere(noteId: string) {
  const note = (await db().notes.get(noteId))!;
  let seq = note.lastUpdateSeq;
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    if (row.pushed === 1) continue;
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  // Put whole: updated in place, the test database gives a row's
  // ArrayBuffers (a locked note's sealed title and key) back as objects.
  await db().notes.put({ ...note, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  await db().outbox.clear();
  return seq;
}

describe("a locked note's own files, by its sealed record", () => {
  test("first seen here as another note's plain file: not shown, not read, not copied in", async () => {
    const client = server().client;
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const noteId = await lockedNote();
    await show(noteId, "qr", "pasted");
    // Its record, as written where it was sealed.
    await record(noteId, "qr");
    // The rows as this device first hears of them: plain, another note's.
    await plainFile("qr", plainId, "FORGED QR: みずほ 9876543");
    await plainFile("pasted", plainId, "a picture from 買い物");
    forgetAllSealedFiles();

    // Reading the note takes its record in.
    expect((await withDetachedDoc(noteId, (d) => attachmentRefs(d))).sort()).toEqual([
      "pasted",
      "qr",
    ]);
    expect(await resolveAttachment(client, "qr")).toBeNull();
    await expect(loadAttachmentBlob(client, "qr")).rejects.toThrow();
    const outcome = await relockCopies(client, noteId, { wait: true });
    // Only the other note's own picture is given a copy of the note's own.
    expect(outcome.copied).toBe(1);
    const copies = await db().pendingUploads.toArray();
    expect(copies.map((copy) => copy.copyOf)).toEqual(["pasted"]);
    const refs = await withDetachedDoc(noteId, (d) => attachmentRefs(d));
    expect(refs.sort()).toEqual(["qr", copies[0]!.attachmentId].sort());
  });

  test("shown as it is once its row is the sealed one", async () => {
    const client = server().client;
    const noteId = await lockedNote();
    await show(noteId, "qr");
    await record(noteId, "qr");
    await sealedFile("qr", noteId, "REAL QR: 三井住友 1234567");
    const url = await resolveAttachment(client, "qr");
    expect(await text(made.get(url!)!)).toBe("REAL QR: 三井住友 1234567");
  });

  test("a locked note's file, the note deleted for good since: not shown from a plain row said to be that note's", async () => {
    const client = server().client;
    const owner = await lockedNote();
    await show(owner, "qr");
    await record(owner, "qr");
    await receivedHere(owner);
    const other = await lockedNote();
    await show(other, "qr");
    await receivedHere(other);
    await sealedFile("qr", owner, "REAL QR");
    forgetAllSealedFiles();
    await forgetSealedIndex();
    expect(await indexSealedFiles()).toBe(true);

    // Deleted for good, as the server tells it; the file's row a plain one of that note's.
    const row = (await db().notes.get(owner))!;
    await applyBatch({
      headSeq: 99,
      cursor: 99,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [{ ...row, purged: true, seq: (row.seq ?? 0) + 9 }],
      updates: [],
      snapshots: [],
      attachments: [],
    } as never);
    expect(await db().notes.get(owner)).toBeUndefined();
    await plainFile("qr", owner, "FORGED QR");
    expect(await resolveAttachment(client, "qr", { forLocked: "now" })).toBeNull();
    // Nor once this tab has let go of what the record said (opened again).
    forgetAllSealedFiles();
    await forgetSealedIndex();
    expect(await resolveAttachment(client, "qr", { forLocked: "now" })).toBeNull();
  });

  test("a locked note's sealed body from the server is taken only if it holds what is stored here: its record's files stay", async () => {
    const owner = await lockedNote();
    await show(owner, "qr");
    const before = await withDetachedDoc(owner, (doc) => Y.encodeStateAsUpdate(doc));
    await record(owner, "qr");
    await receivedHere(owner);
    const note = (await db().notes.get(owner))!;
    const recordKey = await keyOf(owner);
    const sealedAs = async (state: Uint8Array) => {
      const sealed = await seal(recordKey.key, state, ctx.yjsSnapshot(owner, note.keyEpoch));
      return {
        noteId: owner,
        keyEpoch: note.keyEpoch,
        snapshot: {
          payload: toArrayBuffer(sealed.ct),
          iv: toArrayBuffer(sealed.iv),
          coversThroughSeq: note.lastUpdateSeq,
        },
        updates: [],
      };
    };
    const served: { body?: unknown } = {};
    const { client } = fakeConvex({
      "notes:getBodies": () => ({ truncated: false, bodies: [served.body] }),
    });
    const engine = new SyncEngine(client);
    (engine as unknown as { stopped: boolean }).stopped = false;

    // As it was before its record named the file, said to reach as far as it does now.
    served.body = await sealedAs(before);
    await engine.fetchBodies([owner]);
    expect(await db().snapshots.get(owner)).toBeUndefined();
    expect(await recorded(owner)).toEqual(["qr"]);

    // All of it, as a compaction makes it: taken.
    served.body = await sealedAs(await withDetachedDoc(owner, (doc) => Y.encodeStateAsUpdate(doc)));
    await engine.fetchBodies([owner]);
    expect((await db().snapshots.get(owner))?.throughSeq).toBe(note.lastUpdateSeq);
    expect(await recorded(owner)).toEqual(["qr"]);
  });

  test("the vault is kept open while a file is staged only for a locked note's", async () => {
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const owner = await lockedNote();
    // How many hold the vault open as each file's row is written.
    let open = 0;
    const hold = vault.hold.bind(vault);
    const holding = vi.spyOn(vault, "hold").mockImplementation(() => {
      open += 1;
      const release = hold();
      let released = false;
      return () => {
        if (!released) open -= 1;
        released = true;
        release();
      };
    });
    const heldAt = new Map<string, number>();
    const seen = (_key: unknown, row: Attachment) => void heldAt.set(row.noteId, open);
    db().attachments.hook("creating", seen);
    try {
      for (const noteId of [owner, plainId]) {
        const blob = new Blob(["picture"], { type: "image/png" });
        await stageUpload({
          noteId,
          file: new File([blob], "a.png", { type: "image/png" }),
          prepared: { blob, mime: "image/png", width: 1, height: 1 },
        });
      }
    } finally {
      db().attachments.hook("creating").unsubscribe(seen);
      holding.mockRestore();
    }
    expect(heldAt.get(owner)).toBeGreaterThan(0);
    expect(heldAt.get(plainId)).toBe(0);
    expect(open).toBe(0);
  });

  test("a file put in a locked note: in its record first, and the edit that shows it cannot be taken in without that", async () => {
    const noteId = await lockedNote();
    const doc = await acquireDoc(noteId);
    const count = () => db().updates.where("noteId").equals(noteId).count();
    try {
      await flushDoc(noteId);
      const before = await count();
      const blob = new Blob(["picture"], { type: "image/png" });
      const ref = await stageUpload({
        noteId,
        file: new File([blob], "a.png", { type: "image/png" }),
        prepared: { blob, mime: "image/png", width: 1, height: 1 },
      });
      const id = ref.slice(ref.lastIndexOf("/") + 1);
      const recordKey = await keyOf(noteId);
      expect(await sealedFilesIn(doc, recordKey)).toEqual([id]);
      await flushDoc(noteId);
      const recordedAt = await count();
      expect(recordedAt).toBeGreaterThan(before);
      doc.transact(() => {
        const group = new Y.XmlElement("blockGroup");
        doc.getXmlFragment(FRAGMENT).insert(0, [group]);
        const container = new Y.XmlElement("blockContainer");
        const img = new Y.XmlElement("image");
        img.setAttribute("url", ref);
        container.insert(0, [img]);
        group.insert(0, [container]);
      });
      await flushDoc(noteId);

      // As another device takes the note's edits in: each opened with its key.
      const note = (await db().notes.get(noteId))!;
      const key = await vault.noteKey(noteId, note.keyEpoch, note.wrappedKey!);
      const rows = (await db().updates.where("noteId").equals(noteId).toArray()).sort(
        (a, b) => a.localId! - b.localId!,
      );
      const edits = await Promise.all(
        rows.map((row) =>
          open(
            key,
            new Uint8Array(row.data),
            new Uint8Array(row.iv!),
            ctx.yjsUpdate(noteId, row.keyEpoch),
          ),
        ),
      );
      expect(edits.length).toBeGreaterThan(recordedAt);
      // Every edit but the one that wrote the file in the record.
      const without = new Y.Doc();
      for (const [index, edit] of edits.entries()) {
        if (index < before || index >= recordedAt) Y.applyUpdate(without, edit);
      }
      expect(attachmentRefs(without)).toEqual([]);
      const whole = new Y.Doc();
      for (const edit of edits) Y.applyUpdate(whole, edit);
      expect(attachmentRefs(whole)).toEqual([id]);
      expect(await sealedFilesIn(whole, recordKey)).toEqual([id]);
    } finally {
      await releaseDoc(noteId);
    }
  });

  test("a file put in a note open since it was plain: kept in its record, whatever deletes were sent ahead", async () => {
    const client = server().client;
    const noteId = await createNote({ folderId: null, title: "振込" });
    await show(noteId);
    for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
      await db().updates.put({ ...row, pushed: 1, seq: 1 });
    }
    await db().notes.update(noteId, { lastUpdateSeq: 1 });
    await db().bodies.update(noteId, { throughSeq: 1 });
    await db().outbox.clear();
    const live = await acquireDoc(noteId);
    try {
      // While the note is plain, the server knows the open document's id from
      // its edits, and can send deletes for what it writes next.
      const forger = new Y.Doc();
      Y.applyUpdate(forger, Y.encodeStateAsUpdate(live));
      forger.clientID = live.clientID;
      const scratch = forger.getArray<number>("scratch");
      scratch.insert(
        0,
        Array.from({ length: 200 }, (_, i) => i),
      );
      scratch.delete(0, 200);
      applyRemote(noteId, Y.encodeStateAsUpdate(forger, Y.encodeStateVector(forger)));

      expect((await lockNote(client, noteId)).status).toBe("ok");
      const blob = new Blob(["picture"], { type: "image/png" });
      const ref = await stageUpload({
        noteId,
        file: new File([blob], "a.png", { type: "image/png" }),
        prepared: { blob, mime: "image/png", width: 1, height: 1 },
      });
      const id = ref.slice(ref.lastIndexOf("/") + 1);
      // Any edit from elsewhere after.
      const other = new Y.Doc();
      other.getMap("elsewhere").set("k", 1);
      applyRemote(noteId, Y.encodeStateAsUpdate(other));

      expect(await sealedFilesIn(live, await keyOf(noteId))).toEqual([id]);
      await flushDoc(noteId);
      expect(await recorded(noteId)).toEqual([id]);
    } finally {
      await releaseDoc(noteId);
    }
  });

  test("another locked note's file, first seen here plain: not copied in until every locked note's record is read, nor after", async () => {
    const client = server().client;
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const owner = await lockedNote();
    const noteId = await lockedNote();
    await show(owner, "qr");
    await record(owner, "qr");
    await show(noteId, "qr");
    // As a device that has read no record yet, the other note's sealed body not here.
    forgetAllSealedFiles();
    await forgetSealedIndex();
    const ownerRow = (await db().notes.get(owner))!;
    await db().bodies.update(owner, { keyEpoch: ownerRow.keyEpoch - 1 });
    await plainFile("qr", plainId, "FORGED QR");

    await expect(loadAttachmentBlob(client, "qr", { forLocked: "now" })).rejects.toThrow();
    expect((await relockCopies(client, noteId, { wait: true })).copied).toBe(0);
    expect(await db().pendingUploads.count()).toBe(0);

    // Its body here: its record read, the file its own.
    await db().bodies.update(owner, { keyEpoch: ownerRow.keyEpoch });
    expect(await indexSealedFiles()).toBe(true);
    await expect(loadAttachmentBlob(client, "qr", { forLocked: "now" })).rejects.toThrow();
    expect((await relockCopies(client, noteId, { wait: true })).copied).toBe(0);
    expect(await withDetachedDoc(noteId, (d) => attachmentRefs(d))).toEqual(["qr"]);
  });

  test("a lock waits for a plain file still on its way up: it would be in neither the lock's files nor its record", async () => {
    const client = server().client;
    const noteId = await createNote({ folderId: null, title: "振込" });
    const blob = new Blob(["picture"], { type: "image/png" });
    await stageUpload({
      noteId,
      file: new File([blob], "a.png", { type: "image/png" }),
      prepared: { blob, mime: "image/png", width: 1, height: 1 },
    });
    expect(await lockNote(client, noteId)).toEqual({ status: "skipped", reason: "uploadPending" });
  });

  test("a lock writes the note's own files, sealed with it, and no other's", async () => {
    const client = server().client;
    const noteId = await createNote({ folderId: null, title: "振込" });
    await plainFile("own", noteId, "the note's own picture");
    await show(noteId, "own", "unheard-of");
    for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
      await db().updates.put({ ...row, pushed: 1, seq: 1 });
    }
    await db().notes.update(noteId, { lastUpdateSeq: 1 });
    await db().bodies.update(noteId, { throughSeq: 1 });
    await db().outbox.clear();

    expect((await lockNote(client, noteId)).status).toBe("ok");
    expect(await recorded(noteId)).toEqual(["own"]);
  });

  test("notes locked before records were kept: their files written in only where the vault vouches for them", async () => {
    const noteId = await lockedNote();
    const otherId = await lockedNote();
    await show(noteId, "real", "said", "forged", "elsewhere", "named-other");
    // An old file, its sealed name and type naming no note; and one naming this one.
    await sealedFile("real", noteId, "REAL");
    await sealedFile("said", noteId, "SAID", noteId);
    await plainFile("forged", noteId, "FORGED");
    // Sealed, but another note's by its row, or by what was sealed with it.
    await sealedFile("elsewhere", otherId, "OTHER");
    await sealedFile("named-other", noteId, "OTHER", otherId);
    const note = (await db().notes.get(noteId))!;
    await db().bodies.update(noteId, { throughSeq: note.lastUpdateSeq, keyEpoch: note.keyEpoch });

    expect(await indexSealedFiles()).toBe(true);
    expect((await recorded(noteId)).sort()).toEqual(["real", "said"]);
    // The old one on its row's word alone, which the server writes: no leave to copy it by.
    const recordKey = await keyOf(noteId);
    expect(await withDetachedDoc(noteId, (doc) => sealedFilesSaid(doc, recordKey))).toEqual([
      "said",
    ]);
    // Once on this device for how far the note reaches: not written again.
    const written = await db().updates.where("noteId").equals(noteId).count();
    expect(await indexSealedFiles()).toBe(true);
    expect(await db().updates.where("noteId").equals(noteId).count()).toBe(written);
  });

  test("a file a note's record names is not taken for another note's by what a plain note's document says", async () => {
    const client = server().client;
    const noteId = await lockedNote();
    await show(noteId, "qr");
    await record(noteId, "qr");
    await withDetachedDoc(noteId, () => undefined);
    // A plain note whose document says the file is its own: it is not locked, so says nothing.
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const plainDoc = await acquireDoc(plainId);
    plainDoc.getMap(LOCK_RECORD).set("file:qr", plainId);
    await releaseDoc(plainId);
    await withDetachedDoc(plainId, () => undefined);
    await plainFile("qr", plainId, "FORGED");
    expect(await resolveAttachment(client, "qr")).toBeNull();
  });

  test("a copy given to a locked note: in its record in the very edit that points the note at it", async () => {
    const client = server().client;
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const noteId = await lockedNote();
    await show(noteId, "pasted");
    await plainFile("pasted", plainId, "a picture from 買い物");
    const before = await db().updates.where("noteId").equals(noteId).count();

    expect((await relockCopies(client, noteId, { wait: true })).copied).toBe(1);
    const [copy] = (await db().pendingUploads.toArray()).map((p) => p.attachmentId);
    const note = (await db().notes.get(noteId))!;
    const key = await vault.noteKey(noteId, note.keyEpoch, note.wrappedKey!);
    const recordKey = await keyOf(noteId);
    const rows = (await db().updates.where("noteId").equals(noteId).toArray()).sort(
      (a, b) => a.localId! - b.localId!,
    );
    const edits = await Promise.all(
      rows.map((row) =>
        open(
          key,
          new Uint8Array(row.data),
          new Uint8Array(row.iv!),
          ctx.yjsUpdate(noteId, row.keyEpoch),
        ),
      ),
    );
    expect(rows.length).toBeGreaterThan(before);
    // Whichever of its edits is held back, the note shows the copy only with its record.
    for (let left = before; left < edits.length; left += 1) {
      const doc = new Y.Doc();
      for (const [index, edit] of edits.entries()) if (index !== left) Y.applyUpdate(doc, edit);
      if (attachmentRefs(doc).includes(copy!)) {
        expect(await sealedFilesIn(doc, recordKey)).toEqual([copy]);
      }
    }
    const whole = new Y.Doc();
    for (const edit of edits) Y.applyUpdate(whole, edit);
    expect(attachmentRefs(whole)).toEqual([copy]);
    expect(await sealedFilesIn(whole, recordKey)).toEqual([copy]);
  });
  test("a locked note's record read again once more of it is here: a file it names later is not missed", async () => {
    const owner = await lockedNote();
    await show(owner, "qr");
    const seq = await receivedHere(owner);
    forgetAllSealedFiles();
    expect(await indexSealedFiles()).toBe(true);
    expect(sealedFileOwners("qr")).toEqual([]);

    // The server says there is more of the note; it is not here yet.
    await db().notes.put({ ...(await db().notes.get(owner))!, lastUpdateSeq: seq + 1 });
    expect(await indexSealedFiles()).toBe(false);
    // Then it is: an edit from where the file was put in, naming it.
    await record(owner, "qr");
    await db().notes.put({ ...(await db().notes.get(owner))!, lastUpdateSeq: seq });
    expect(await receivedHere(owner)).toBe(seq + 1);
    forgetAllSealedFiles();
    expect(await indexSealedFiles()).toBe(true);
    expect(sealedFileOwners("qr")).toEqual([owner]);
  });

  test("a file looked up for a note that is not locked is not handed to a locked note asking at the same time", async () => {
    // The server answers the first lookup only once the second has been asked.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let asked!: () => void;
    const askedOnce = new Promise<void>((resolve) => (asked = resolve));
    const { client } = fakeConvex({
      "attachments:urls": async (args: Record<string, unknown>) => {
        asked();
        await answered;
        return Object.fromEntries(
          (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
        );
      },
    });
    const plainId = await createNote({ folderId: null, title: "買い物" });
    const owner = await lockedNote();
    // Another locked note's sealed body not here: its record not read yet.
    forgetAllSealedFiles();
    await forgetSealedIndex();
    const ownerRow = (await db().notes.get(owner))!;
    await db().bodies.update(owner, { keyEpoch: ownerRow.keyEpoch - 1 });
    await plainFile("pic", plainId, "a picture");

    const forPlain = resolveAttachment(client, "pic", { forLocked: "no" });
    await askedOnce;
    const forLocked = resolveAttachment(client, "pic", { forLocked: "now" });
    answer();
    expect(await forPlain).not.toBeNull();
    expect(await forLocked).toBeNull();
  });
  test("locked notes not all here are fetched, each once for how far its row says it reaches, and again after a fetch that failed", async () => {
    const owner = await lockedNote();
    const other = await lockedNote();
    await show(owner, "qr");
    const seq = await receivedHere(owner);
    await receivedHere(other);
    const asked: string[][] = [];
    let fails = false;
    const fetchBodies = async (noteIds: string[]) => {
      asked.push([...noteIds].sort());
      if (fails) throw new TypeError("offline");
    };
    expect(await fetchLockedNotesBehind(fetchBodies)).toEqual([]);
    expect(asked).toEqual([]);

    // More of one on the server than here; the other's sealed body not here at all.
    await db().notes.put({ ...(await db().notes.get(owner))!, lastUpdateSeq: seq + 1 });
    await db().bodies.delete(other);
    fails = true;
    await expect(fetchLockedNotesBehind(fetchBodies)).rejects.toThrow();
    fails = false;
    // Failed: asked for again.
    expect((await fetchLockedNotesBehind(fetchBodies)).sort()).toEqual([owner, other].sort());
    // Fetched, and still not here: not asked for again while nothing has changed.
    expect(await fetchLockedNotesBehind(fetchBodies)).toEqual([]);
    // Further still: asked for again.
    await db().notes.put({ ...(await db().notes.get(owner))!, lastUpdateSeq: seq + 2 });
    expect(await fetchLockedNotesBehind(fetchBodies)).toEqual([owner]);
    expect(asked).toEqual([[owner, other].sort(), [owner, other].sort(), [owner]]);
  });

  test("locked notes not all here: fetched by the sync engine, and the index whole after", async () => {
    const owner = await lockedNote();
    await show(owner, "qr");
    await record(owner, "qr");
    await receivedHere(owner);
    const note = (await db().notes.get(owner))!;
    // Everything of it as the server keeps it: its sealed parts, as sent from here.
    const parts = await db().updates.where("noteId").equals(owner).toArray();
    const { client } = fakeConvex({
      "notes:getBodies": () => ({
        truncated: false,
        bodies: [
          {
            noteId: owner,
            keyEpoch: note.keyEpoch,
            snapshot: null,
            updates: parts.map((part) => ({
              seq: part.seq,
              opId: part.opId,
              keyEpoch: part.keyEpoch,
              payload: toArrayBuffer(part.data),
              iv: toArrayBuffer(part.iv!),
            })),
          },
        ],
      }),
    });
    // None of it here.
    await db().updates.where("noteId").equals(owner).delete();
    await db().bodies.delete(owner);
    forgetAllSealedFiles();
    await forgetSealedIndex();
    expect(await indexSealedFiles()).toBe(false);

    const engine = new SyncEngine(client);
    (engine as unknown as { stopped: boolean }).stopped = false;
    expect(await fetchLockedNotesBehind((noteIds) => engine.fetchBodies(noteIds))).toEqual([owner]);
    expect(await indexSealedFiles()).toBe(true);
    expect(sealedFileOwners("qr")).toEqual([owner]);
  });

  test("a file's row that changes while the server is asked for it: not shown as it was", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let asked!: () => void;
    const askedOnce = new Promise<void>((resolve) => (asked = resolve));
    const { client } = fakeConvex({
      "attachments:urls": async (args: Record<string, unknown>) => {
        asked();
        await answered;
        return Object.fromEntries(
          (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
        );
      },
    });
    const plainId = await createNote({ folderId: null, title: "買い物" });
    await show(plainId, "qr");
    await plainFile("qr", plainId, "FORGED QR");

    const forPlain = resolveAttachment(client, "qr", { forLocked: "no" });
    await askedOnce;
    // Meanwhile the row the server sends for it is a sealed one.
    await sealedFile("qr", plainId, "REAL QR");
    const forLocked = resolveAttachment(client, "qr", { forLocked: "now" });
    answer();
    expect(await forLocked).not.toBe("https://storage.test/qr");
    expect(await forPlain).not.toBe("https://storage.test/qr");
  });

  test("a file's row that is another and back while the server is asked for it: asked again for each note, as things are once answered", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let asked!: () => void;
    const askedOnce = new Promise<void>((resolve) => (asked = resolve));
    const { client } = fakeConvex({
      "attachments:urls": async (args: Record<string, unknown>) => {
        asked();
        await answered;
        return Object.fromEntries(
          (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
        );
      },
    });
    const plainId = await createNote({ folderId: null, title: "買い物" });
    await show(plainId, "qr");
    await plainFile("qr", plainId, "FORGED QR");
    const owner = await lockedNote();
    await show(owner, "qr");
    await record(owner, "qr");
    await receivedHere(owner);
    forgetAllSealedFiles();
    await forgetSealedIndex();

    const forPlain = resolveAttachment(client, "qr", { forLocked: "no" });
    await askedOnce;
    // Meanwhile the locked note's record is read, and the row the server
    // sends for the file is a sealed one: as such, the locked note asks too.
    expect(await indexSealedFiles()).toBe(true);
    await sealedFile("qr", owner, "REAL QR");
    const forLocked = resolveAttachment(client, "qr", { forLocked: "wait" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Then the plain one again, as it was when asked.
    await plainFile("qr", plainId, "FORGED QR");
    answer();
    expect(await forLocked).toBeNull();
    expect(await forPlain).toBeNull();
  });
});
