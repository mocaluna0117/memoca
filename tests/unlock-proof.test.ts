import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { importAesKey } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData } from "@/lib/db";
import { type PullBatch, applyBatch } from "@/lib/sync/apply";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { changeNote } from "@/lib/vault/cascade";
import { heldUnlocks, settleHeldUnlocks, takeHeldUnlock } from "@/lib/vault/unlock-proof";
import type { Note, Sealed } from "@/lib/types";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

type RemoteNote = PullBatch["notes"][number];

let raw: Uint8Array;

beforeEach(async () => {
  await resetLocalData();
  await seedInbox();
  const prepared = await prepareVault("パスワード", FAST_ARGON, { keepRaw: true });
  raw = prepared.takeRaw()!;
  prepared.adopt();
});

afterEach(() => {
  vault.lock();
});

/** A note locked here from the start, with a real key: one written in a locked folder. */
async function lockedHere(): Promise<Note> {
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId, title: "口座" });
  // What was written of it here (its sealed record), sent.
  let seq = 0;
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    seq += 1;
    await db().updates.put({ ...row, pushed: 1, seq });
  }
  // Put whole: updated in place, the test database gives the sealed title and key back as objects.
  await db().notes.put({ ...(await db().notes.get(noteId))!, lastUpdateSeq: seq });
  await db().bodies.update(noteId, { throughSeq: seq });
  await db().outbox.clear();
  const note = (await db().notes.get(noteId))!;
  expect(note).toMatchObject({ locked: true, keyEpoch: 1 });
  return note;
}

/** The row another device's unlock leaves on the server. */
const unlocked = (note: Note, over: Partial<RemoteNote> = {}): RemoteNote =>
  ({
    ...note,
    locked: false,
    keyEpoch: note.keyEpoch + 1,
    wrappedKey: undefined,
    lockOrigin: undefined,
    titleSealed: undefined,
    title: "口座",
    preview: "振込先",
    lastUpdateSeq: 3,
    snapshotSeq: 3,
    // An unlock writes the title it had under the lock, with the lock's stamp.
    ts: {
      ...note.ts,
      lock: { t: note.ts.lock.t + 10, d: "other" },
      title: { t: note.ts.lock.t + 10, d: "other" },
    },
    seq: 10,
    ...over,
  }) as RemoteNote;

const batchOf = (notes: RemoteNote[]): PullBatch =>
  ({
    headSeq: 10,
    cursor: 10,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes,
    updates: [],
    snapshots: [],
    attachments: [],
  }) as unknown as PullBatch;

/** Takes rows in as the sync engine does (SyncEngine.takeUnlocks). */
const take = async (rows: RemoteNote[]) => {
  await applyBatch(batchOf(rows), new Set(rows.map((row) => row.noteId)));
};

describe("an unlock from another device", () => {
  test("is taken with the proof its vault sealed", async () => {
    const note = await lockedHere();
    const proof = await vault.sealUnlockProof(note.noteId, 2);

    const result = await applyBatch(batchOf([unlocked(note, { unlockProof: proof })]));
    expect(await db().notes.get(note.noteId)).toMatchObject({
      locked: false,
      keyEpoch: 2,
      title: "口座",
    });
    expect(result.needBodies).toContain(note.noteId);
    expect(await heldUnlocks()).toEqual({});
  });

  test("without one, or with one of another note or epoch, is held: the note stays locked, its body not fetched", async () => {
    const note = await lockedHere();
    const other = await vault.sealUnlockProof("another-note", 2);
    const later = await vault.sealUnlockProof(note.noteId, 3);
    const forged: Sealed = { ct: new ArrayBuffer(24), iv: new ArrayBuffer(12) };

    for (const unlockProof of [undefined, other, later, forged]) {
      const result = await applyBatch(batchOf([unlocked(note, { unlockProof })]));
      // Before: taken, the server's text shown as the note, and what the
      // person typed into it sent in plaintext.
      expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true, keyEpoch: 1 });
      expect(result.needBodies).not.toContain(note.noteId);
      expect(Object.keys(await heldUnlocks())).toEqual([note.noteId]);
      // Checked as it came, the vault open: the note asks at once.
      expect((await heldUnlocks())[note.noteId]?.checked).toBe(true);
    }
  });

  test("of a note locked here just as it came (after its unlocks were looked at): held all the same", async () => {
    const note = await lockedHere();
    // As the unlocks are looked at, the note is not locked here yet...
    await db().notes.put({ ...note, locked: false });
    const database = db();
    const original = database.transaction.bind(database);
    let flipped = false;
    const spy = vi.spyOn(database, "transaction").mockImplementation((async (
      ...args: unknown[]
    ) => {
      // ...and it is by the time the batch is taken in.
      if (!flipped) {
        flipped = true;
        await database.notes.put(note);
      }
      return (original as (...a: unknown[]) => unknown)(...args);
    }) as never);
    try {
      const result = await applyBatch(batchOf([unlocked(note)]));
      expect(result.needBodies).not.toContain(note.noteId);
    } finally {
      spy.mockRestore();
    }
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true, keyEpoch: 1 });
    // Not looked at with the vault: the proof is looked at later.
    expect((await heldUnlocks())[note.noteId]?.checked).toBe(false);
  });

  test("that came with the vault closed is held, and taken once the vault is open and it is proven", async () => {
    const note = await lockedHere();
    const proof = await vault.sealUnlockProof(note.noteId, 2);
    vault.lock();

    await applyBatch(batchOf([unlocked(note, { unlockProof: proof })]));
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true, keyEpoch: 1 });
    // Closed: nothing is checked.
    expect((await heldUnlocks())[note.noteId]?.checked).toBe(false);
    expect(await settleHeldUnlocks(take)).toEqual({ taken: 0, unproven: [] });

    vault.adopt(await importAesKey(raw));
    expect(await settleHeldUnlocks(take)).toEqual({ taken: 1, unproven: [] });
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: false, keyEpoch: 2 });
    expect(await heldUnlocks()).toEqual({});
  });

  test("with no proof is asked about on the note, and taken only when the person says it was theirs", async () => {
    const note = await lockedHere();
    await applyBatch(batchOf([unlocked(note)]));

    expect(await settleHeldUnlocks(take)).toEqual({ taken: 0, unproven: [note.noteId] });
    expect((await heldUnlocks())[note.noteId]?.checked).toBe(true);
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true });

    expect(await takeHeldUnlock(note.noteId, take)).toBe(true);
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: false, keyEpoch: 2 });
    expect(await heldUnlocks()).toEqual({});
  });

  test("held, is let go once the note is locked again elsewhere", async () => {
    const note = await lockedHere();
    await applyBatch(batchOf([unlocked(note)]));
    expect(Object.keys(await heldUnlocks())).toEqual([note.noteId]);

    // Locked again at epoch 3, with a key only the vault can have wrapped.
    const { wrapped } = await vault.createNoteKey(note.noteId, 3);
    await applyBatch(
      batchOf([
        {
          ...note,
          keyEpoch: 3,
          wrappedKey: wrapped,
          ts: { ...note.ts, lock: { t: note.ts.lock.t + 20, d: "other" } },
          seq: 11,
        } as RemoteNote,
      ]),
    );
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true, keyEpoch: 3 });
    expect(await heldUnlocks()).toEqual({});
  });
});

describe("a locked note deleted here", () => {
  test("purged, then sent again under its id in plaintext: not taken as a note", async () => {
    const note = await lockedHere();
    await applyBatch(
      batchOf([{ ...note, purged: true, deletedAt: Date.now(), seq: 10 } as RemoteNote]),
    );
    expect(await db().notes.get(note.noteId)).toBeUndefined();

    const result = await applyBatch(
      batchOf([
        unlocked(note, {
          purged: false,
          deletedAt: null,
          lastUpdateSeq: 0,
          snapshotSeq: 0,
          seq: 11,
        }),
      ]),
    );
    // Before: a new plain note under the id, and an editor still open on
    // the old one wrote what it held, and what was typed, in plaintext.
    expect(await db().notes.get(note.noteId)).toBeUndefined();
    expect(result.needBodies).not.toContain(note.noteId);
    // Nothing to ask about: there is no note here to take it into.
    expect(await settleHeldUnlocks(take)).toEqual({ taken: 0, unproven: [] });
    expect(await heldUnlocks()).toEqual({});
  });

  test.each([2, 1, 0])(
    "purged, and sent again under its id in plaintext at epoch %i in the same batch: not taken as a note",
    async (keyEpoch) => {
      const note = await lockedHere();
      const result = await applyBatch(
        batchOf([
          { ...note, purged: true, deletedAt: Date.now(), seq: 10 } as RemoteNote,
          unlocked(note, {
            keyEpoch,
            purged: false,
            deletedAt: null,
            lastUpdateSeq: 0,
            snapshotSeq: 0,
            seq: 11,
          }),
        ]),
      );
      expect(await db().notes.get(note.noteId)).toBeUndefined();
      expect(result.needBodies).not.toContain(note.noteId);
    },
  );

  test("an unlocked note purged is not marked: one made again under its id is taken", async () => {
    const folderId = (await db().folders.toCollection().first())!.folderId;
    const noteId = await createNote({ folderId, title: "買い物" });
    const note = (await db().notes.get(noteId))!;
    await applyBatch(
      batchOf([{ ...note, purged: true, deletedAt: Date.now(), seq: 10 } as RemoteNote]),
    );
    await applyBatch(batchOf([{ ...note, title: "買い物", seq: 11 } as RemoteNote]));
    expect(await db().notes.get(noteId)).toMatchObject({ locked: false });
  });
});

describe("an unlock made here", () => {
  test("is sent with a proof this vault opens, for the note and the epoch it is unlocked at", async () => {
    const note = await lockedHere();
    const server = fakeConvex({
      "vault:unlockNote": () => ({ status: "ok" }),
      "attachments:urls": () => ({}),
    });
    expect(await changeNote(server.client, null, note.noteId, "unlock", "note")).toBeNull();
    const [call] = server.callsTo("vault:unlockNote");
    const proof = call!.args.proof as Sealed;
    expect(call!.args.keyEpoch).toBe(2);
    expect(await vault.checkUnlockProof(note.noteId, 2, proof)).toBe(true);
    expect(await vault.checkUnlockProof(note.noteId, 3, proof)).toBe(false);
  });

  test("of a note whose unlock elsewhere is held: done only once that is taken", async () => {
    const server = fakeConvex({
      "vault:unlockNote": () => ({ status: "rejected", reason: "notLocked" }),
      "attachments:urls": () => ({}),
    });
    const engine = { takeUnlocks: take, compact: async () => false } as never;

    // No proof: still locked here, so not said to be done; the note asks.
    const note = await lockedHere();
    await applyBatch(batchOf([unlocked(note)]));
    expect(await changeNote(server.client, engine, note.noteId, "unlock", "note")).toBe(
      "heldUnlock",
    );
    expect(await db().notes.get(note.noteId)).toMatchObject({ locked: true, keyEpoch: 1 });
    expect((await heldUnlocks())[note.noteId]?.checked).toBe(true);

    // Proven (it came with the vault closed): taken, and done.
    const other = await lockedHere();
    const proof = await vault.sealUnlockProof(other.noteId, 2);
    vault.lock();
    await applyBatch(batchOf([unlocked(other, { unlockProof: proof })]));
    vault.adopt(await importAesKey(raw));
    expect(await changeNote(server.client, engine, other.noteId, "unlock", "note")).toBeNull();
    expect(await db().notes.get(other.noteId)).toMatchObject({ locked: false, keyEpoch: 2 });
  });
});
