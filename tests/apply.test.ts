import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db, getMeta, resetLocalData } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { type PullBatch, applyBatch } from "@/lib/sync/apply";
import type { Attachment, Note } from "@/lib/types";
import { zero } from "./helpers/seed";

const note = (noteId: string, over: Partial<Note> = {}): Note => ({
  noteId,
  folderId: null,
  kind: "note",
  title: noteId,
  preview: null,
  pinned: false,
  sortKey: "a",
  locked: false,
  keyEpoch: 0,
  deletedAt: null,
  purged: false,
  lastUpdateSeq: 0,
  snapshotSeq: 0,
  ts: { title: zero, preview: zero, place: zero, pin: zero, trash: zero, lock: zero },
  seq: 1,
  updatedAt: 0,
  ...over,
});

const file = (attachmentId: string, over: Partial<Attachment> = {}): Attachment => ({
  attachmentId,
  noteId: "n1",
  status: "committed",
  bytes: 10,
  mime: "image/webp",
  name: "a.webp",
  locked: false,
  width: 1,
  height: 1,
  deletedAt: null,
  seq: 1,
  ...over,
});

const batch = (over: Partial<PullBatch>): PullBatch =>
  ({
    folders: [],
    notes: [],
    updates: [],
    snapshots: [],
    attachments: [],
    cursor: 2,
    complete: true,
    ...over,
  }) as unknown as PullBatch;

beforeEach(() => resetLocalData());

describe("a pull that removes things", () => {
  // Both used to abort the whole batch, touching tables the transaction did
  // not include; the cursor then never moved past them, so this device heard
  // nothing more from the server.
  test("a note purged from the trash goes, with its snapshot and body, and the cursor moves on", async () => {
    await db().notes.put(note("n1", { deletedAt: 1 }));
    await db().snapshots.put({
      noteId: "n1",
      data: new Uint8Array([1]),
      keyEpoch: 0,
      throughSeq: 1,
    });
    await db().bodies.put({ noteId: "n1", throughSeq: 1, keyEpoch: 0, text: "本文", updatedAt: 0 });

    await applyBatch(batch({ notes: [{ ...note("n1"), purged: true, seq: 2 }] as never }));

    expect(await db().notes.get("n1")).toBeUndefined();
    expect(await db().snapshots.get("n1")).toBeUndefined();
    expect(await db().bodies.get("n1")).toBeUndefined();
    expect(await getMeta<number>(META.cursor, 0)).toBe(2);
  });

  test("a deleted file goes, with its cached copy, and the cursor moves on", async () => {
    await db().attachments.put(file("a1"));
    await db().blobs.put({ attachmentId: "a1", blob: new Blob(["x"]), bytes: 1, lastUsed: 0 });

    await applyBatch(batch({ attachments: [{ ...file("a1"), deletedAt: 5, seq: 2 }] as never }));

    expect(await db().attachments.get("a1")).toBeUndefined();
    expect(await db().blobs.get("a1")).toBeUndefined();
    expect(await getMeta<number>(META.cursor, 0)).toBe(2);
  });
});

describe("a file stays the note's it was made for", () => {
  const locked = (over: Partial<Attachment> = {}) =>
    file("f1", {
      locked: true,
      mime: null,
      name: null,
      wrappedKey: { ct: new ArrayBuffer(8), iv: new ArrayBuffer(12) },
      contentIv: new ArrayBuffer(12),
      ...over,
    } as Partial<Attachment>);

  test("a row naming another note is not taken: the file kept as this device has it, and the cursor moves on", async () => {
    await db().attachments.put(locked());
    await applyBatch(
      batch({ attachments: [file("f1", { noteId: "n2", locked: false, seq: 3 })] as never }),
    );
    const row = await db().attachments.get("f1");
    expect(row).toMatchObject({ noteId: "n1", locked: true, seq: 1 });
    expect(await getMeta<number>(META.cursor, 0)).toBe(2);
  });

  test("nor once the file, locked, was deleted here", async () => {
    await db().attachments.put(locked());
    await applyBatch(batch({ attachments: [locked({ deletedAt: 5, seq: 2 })] as never }));
    expect(await db().attachments.get("f1")).toBeUndefined();
    await applyBatch(
      batch({
        attachments: [file("f1", { noteId: "n2", locked: false, seq: 3 })] as never,
        cursor: 3,
      }),
    );
    expect(await db().attachments.get("f1")).toBeUndefined();
  });

  test("nor once said plain under its locked note first, then deleted", async () => {
    await db().notes.put(note("n1", { locked: true, keyEpoch: 1 }));
    await db().attachments.put(locked());
    await applyBatch(
      batch({
        attachments: [
          file("f1", { locked: false, seq: 3 }),
          file("f1", { locked: false, deletedAt: 5, seq: 4 }),
          file("f1", { noteId: "n2", locked: false, seq: 5 }),
        ] as never,
        cursor: 5,
      }),
    );
    expect(await db().attachments.get("f1")).toBeUndefined();
  });

  test("a row for its own note is taken as ever: plain once that note is unlocked; a file never seen here, or a plain one deleted, as it comes", async () => {
    await db().attachments.put(locked());
    await applyBatch(batch({ attachments: [file("f1", { locked: false, seq: 3 })] as never }));
    expect(await db().attachments.get("f1")).toMatchObject({ noteId: "n1", locked: false, seq: 3 });

    await applyBatch(batch({ attachments: [file("f2", { noteId: "n3" })] as never }));
    expect((await db().attachments.get("f2"))?.noteId).toBe("n3");

    await applyBatch(batch({ attachments: [file("f2", { noteId: "n3", deletedAt: 5 })] as never }));
    await applyBatch(batch({ attachments: [file("f2", { noteId: "n4", seq: 6 })] as never }));
    expect((await db().attachments.get("f2"))?.noteId).toBe("n4");
  });
});

describe("a file locked on another device", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("empties the service worker's copies, which may hold it in plaintext", async () => {
    const remove = vi.fn(async () => true);
    vi.stubGlobal("caches", { delete: remove });
    await db().attachments.put(file("a1"));

    await applyBatch(
      batch({ attachments: [{ ...file("a1"), locked: true, mime: null, seq: 2 }] as never }),
    );
    expect(remove).toHaveBeenCalledWith("memoca-media");
  });

  test("leaves them alone for anything else", async () => {
    const remove = vi.fn(async () => true);
    vi.stubGlobal("caches", { delete: remove });
    await db().attachments.put(file("a1", { locked: true }));

    // Already locked here, or new to this device, or plain.
    await applyBatch(
      batch({
        attachments: [
          { ...file("a1"), locked: true, seq: 2 },
          { ...file("a2"), locked: true, seq: 3 },
          { ...file("a3"), seq: 4 },
        ] as never,
      }),
    );
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("a pin from another device", () => {
  /** Notes as a pull brings them. */
  const pulled = (...notes: Note[]) => notes as unknown as PullBatch["notes"];
  const later = (t: number) => ({ t, d: "other" });

  test("its place among the pinned comes on its own stamp, apart from the pin", async () => {
    await db().notes.put(note("n1"));
    const base = note("n1").ts;
    await applyBatch(
      batch({
        notes: pulled(
          note("n1", {
            pinned: true,
            pinKey: "m",
            ts: { ...base, pin: later(5), pinPlace: later(5) },
            seq: 2,
          }),
        ),
      }),
    );
    expect(await db().notes.get("n1")).toMatchObject({ pinned: true, pinKey: "m" });
    // Unpinned there, its place as it was.
    await applyBatch(
      batch({
        notes: pulled(
          note("n1", {
            pinned: false,
            pinKey: "m",
            ts: { ...base, pin: later(6), pinPlace: later(5) },
            seq: 3,
          }),
        ),
        cursor: 3,
      }),
    );
    expect(await db().notes.get("n1")).toMatchObject({ pinned: false, pinKey: "m" });
    // A place written here later than the one that comes: kept.
    const local = (await db().notes.get("n1"))!;
    await db().notes.put({ ...local, pinKey: "g", ts: { ...local.ts, pinPlace: later(9) } });
    await applyBatch(
      batch({
        notes: pulled(
          note("n1", { pinKey: "z", ts: { ...base, pin: later(6), pinPlace: later(7) }, seq: 4 }),
        ),
        cursor: 4,
      }),
    );
    expect((await db().notes.get("n1"))?.pinKey).toBe("g");
  });
});

describe("updates of a note locked (or unlocked) since this device's copy", () => {
  /** An update as the server sends it. */
  const update = (seq: number, keyEpoch: number) => ({
    noteId: "n1",
    opId: `n1-${seq}`,
    deviceId: "elsewhere",
    keyEpoch,
    payload: new Uint8Array([seq]).buffer,
    iv: new Uint8Array(12).buffer,
    seq,
  });

  // A note locked a third time: its copy here is still under the first key,
  // with an update of it. The new key's updates came on their own, the body
  // locked with it still to fetch. Counted as whole, it was never fetched,
  // and the first key's update stayed: the note would not open here.
  test("do not count the body as whole: it is fetched, all of it", async () => {
    await db().notes.put(note("n1", { locked: true, keyEpoch: 1, lastUpdateSeq: 6764 }));
    await db().bodies.put({
      noteId: "n1",
      throughSeq: 6764,
      keyEpoch: 1,
      text: null,
      updatedAt: 0,
    });
    const relocked = note("n1", {
      locked: true,
      keyEpoch: 3,
      lastUpdateSeq: 11863,
      snapshotSeq: 11850,
      seq: 11864,
    });

    const result = await applyBatch(
      batch({ notes: [relocked] as never, updates: [update(11852, 3), update(11863, 3)] as never }),
    );

    expect(result.needBodies).toEqual(["n1"]);
    expect(await db().bodies.get("n1")).toMatchObject({ keyEpoch: 1, throughSeq: 6764 });
  });

  test("on a device with no copy, a note with a snapshot is not whole without it", async () => {
    const locked = note("n1", {
      locked: true,
      keyEpoch: 3,
      lastUpdateSeq: 11863,
      snapshotSeq: 11850,
    });
    const result = await applyBatch(
      batch({ notes: [locked] as never, updates: [update(11863, 3)] as never }),
    );

    expect(result.needBodies).toEqual(["n1"]);
    expect(await db().bodies.get("n1")).toBeUndefined();
  });

  test("on a device with no copy, every update of a note never folded is all of it", async () => {
    const plain = note("n1", { lastUpdateSeq: 2 });
    await applyBatch(
      batch({
        notes: [plain] as never,
        updates: [update(1, 0), update(2, 0)].map((u) => ({ ...u, iv: undefined })) as never,
      }),
    );

    expect(await db().bodies.get("n1")).toMatchObject({ keyEpoch: 0, throughSeq: 2 });
  });
});

describe("which notes a batch named or moved", () => {
  test("new ones, and those whose name or folder changed; not a row that says the same", async () => {
    const rows = (...notes: Note[]) => batch({ notes: notes as never });
    const first = await applyBatch(rows(note("n1", { title: "A" })));
    expect(first.renamed).toEqual(["n1"]);
    const same = await applyBatch(rows(note("n1", { title: "A", seq: 2 })));
    expect(same.renamed).toEqual([]);
    const stamped = { ...note("n1").ts, title: { t: 1, d: "x" } };
    const named = await applyBatch(rows(note("n1", { title: "B", seq: 3, ts: stamped })));
    expect(named.renamed).toEqual(["n1"]);
    const moved = await applyBatch(
      rows(note("n1", { title: "B", folderId: "f", seq: 4, ts: { ...stamped, place: { t: 2, d: "x" } } })),
    );
    expect(moved.renamed).toEqual(["n1"]);
    const updates = await applyBatch(batch({ updates: [] }));
    expect(updates.renamed).toEqual([]);
  });
});

describe("an update from elsewhere", () => {
  test("stamps the note with when it reached the server, not when it was taken in here", async () => {
    await db().notes.put(note("n1", { updatedAt: 500 }));
    const { renamed } = await applyBatch(
      batch({
        updates: [
          { noteId: "n1", opId: "u1", deviceId: "else", keyEpoch: 0, payload: new ArrayBuffer(3), seq: 5, at: 1_000 },
        ] as never,
      }),
    );
    expect(renamed).toEqual([]);
    expect((await db().notes.get("n1"))?.updatedAt).toBe(1_000);
    // Never backwards: a later local stamp stays.
    await db().notes.update("n1", { updatedAt: 5_000 });
    await applyBatch(
      batch({
        updates: [
          { noteId: "n1", opId: "u2", deviceId: "else", keyEpoch: 0, payload: new ArrayBuffer(3), seq: 6, at: 2_000 },
        ] as never,
      }),
    );
    expect((await db().notes.get("n1"))?.updatedAt).toBe(5_000);
  });

  test("this device's own, come back as a header with nothing of it here, has the body fetched", async () => {
    await db().notes.put(note("n1"));
    const { needBodies } = await applyBatch(
      batch({
        updates: [{ noteId: "n1", opId: "mine", deviceId: "me", keyEpoch: 0, seq: 7, at: 1 }] as never,
      }),
    );
    expect(needBodies).toEqual(["n1"]);
    expect(await db().updates.count()).toBe(0);
  });
});
