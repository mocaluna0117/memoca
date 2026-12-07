"use client";

import { ctx } from "@/lib/crypto/context";
import { open } from "@/lib/crypto/primitives";
import { vault } from "@/lib/crypto/vault";
import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import {
  acquireDoc,
  editFromStorage,
  flushDoc,
  releaseDoc,
  withDocFromStorage,
  writeUnseen,
} from "@/lib/sync/docs";
import { attachmentRefs } from "@/lib/sync/ydoc";
import type { Attachment, Note } from "@/lib/types";
import {
  BY_HAND,
  type RecordKey,
  addSealedFiles,
  readLockedBy,
  recordKeyOf,
  rememberSealedFiles,
  sealFiles,
  sealLockedBy,
  sealedFilesIn,
  setLockedBy,
} from "./sealed-record";

/*
 * What this device writes in locked notes' sealed records as the person
 * works with them (see vault/sealed-record): a lock writes the whole record
 * itself (vault/actions lockOnce). A file put in is written in the note's
 * open document, under an id the server has not seen (docs writeUnseen),
 * first in what points at it; the rest is written on the note as storage
 * holds it (docs editFromStorage), and read back from there.
 */

/** What the note's record says keeps it locked, read from storage. */
async function storedLockedBy(note: Note, recordKey: RecordKey) {
  await flushDoc(note.noteId);
  return withDocFromStorage(note.noteId, (doc) => readLockedBy(doc, recordKey));
}

/**
 * Writes in a locked note's sealed record that a file is its own, in its
 * open document, before anything in it points at the file: an edit that
 * shows the file comes after this one, from the same document, and cannot be
 * taken in anywhere without it.
 */
export async function recordOwnFile(noteId: string, attachmentId: string): Promise<void> {
  const note = await db().notes.get(noteId);
  if (!note?.locked || !note.wrappedKey || !vault.isUnlocked) return;
  // Not written (it could not be sealed), the file is still put in: the
  // repair pass writes it in once its row is sealed (indexSealedFiles).
  let recordKey: RecordKey;
  let sealed: Map<string, Uint8Array>;
  try {
    recordKey = await recordKeyOf(note);
    sealed = await sealFiles(recordKey, [attachmentId]);
  } catch {
    return;
  }
  const doc = await acquireDoc(noteId);
  try {
    writeUnseen(doc, noteId, recordKey.epoch);
    addSealedFiles(doc, sealed);
  } finally {
    await releaseDoc(noteId);
  }
}

/** A note made locked, in a locked folder: that folder's lock keeps it so. */
export async function recordLockedBy(noteId: string, by: string): Promise<void> {
  const note = await db().notes.get(noteId);
  if (!note?.locked) return;
  const recordKey = await recordKeyOf(note);
  const sealed = await sealLockedBy(recordKey, by);
  await editFromStorage(noteId, (doc) => setLockedBy(doc, sealed));
}

/**
 * A locked note moved from under one folder's lock: under which now, or
 * none. `person`: the note itself moved by the person here, from wherever
 * the server said it was (not one of a folder's notes moved with it, which
 * are those the server says are in it, nor a folder's unlock handing it
 * over to another's).
 */
type LockMove = { from: string; to: string; epoch: number; person?: boolean };

async function lockMoves(): Promise<Record<string, LockMove>> {
  return getMeta<Record<string, LockMove>>(META.lockMoves, {});
}

/**
 * A move of a locked note the person made here and not written in its
 * record yet ({@link queueLockMoves}), at the note's epoch now: from under
 * which folder's lock, to under which ("note": none).
 */
export async function queuedLockMove(
  noteId: string,
  epoch: number,
): Promise<{ from: string; to: string; person: boolean } | null> {
  const move = (await lockMoves())[noteId];
  return move && move.epoch === epoch
    ? { from: move.from, to: move.to, person: move.person === true }
    : null;
}

/**
 * Whether a move, written in a record that says `by`, changes it: the
 * note moved by the person itself, from under any folder's lock (where the
 * note was is the server's to say); one moved with its folder, or handed
 * over by a folder's unlock, only from that folder's. A note locked by hand
 * stays so.
 */
export function moveApplies(move: { from: string; person: boolean }, by: string): boolean {
  if (by === BY_HAND) return false;
  return move.person || by === move.from;
}

/**
 * Writes down that the person has moved locked notes from under the lock of
 * one folder (`from`) to under another's, or out from under any (`to` is
 * then "note": no folder's unlock takes them off). Written in their records
 * once each can be read, now if the vault is open, else when it next opens
 * ({@link settleLockMoves}). Kept on the device, out of the server's reach:
 * a move the server reports is not the person's, and changes no record.
 *
 * Moved again before it is written, the note keeps where it was first:
 * the record still says that.
 */
export async function queueLockMoves(
  moves: { noteId: string; from: string; to: string | null; epoch: number; person?: boolean }[],
): Promise<void> {
  if (moves.length === 0) return;
  const database = db();
  await database.transaction("rw", database.meta, async () => {
    const queued = await lockMoves();
    for (const move of moves) {
      const before = queued[move.noteId];
      const from = before && before.epoch === move.epoch ? before.from : move.from;
      const to = move.to ?? BY_HAND;
      // The person's own only if each move of it was: one with its folder
      // goes by where the server said the note was.
      const person =
        move.person === true && (!before || before.epoch !== move.epoch || before.person === true);
      if (from === to) delete queued[move.noteId];
      else queued[move.noteId] = { from, to, epoch: move.epoch, ...(person ? { person } : {}) };
    }
    if (Object.keys(queued).length === 0) await database.meta.delete(META.lockMoves);
    else await setMeta(META.lockMoves, queued);
  });
  if (vault.isUnlocked) void settleLockMoves().catch(() => undefined);
}

/**
 * Writes the moves waiting ({@link queueLockMoves}) in the records of the
 * notes that can be read now: locked, with the vault open, and all of the
 * note here. Only a record that says the folder it was moved from: one that
 * says "note" stays so (locked by hand, no move makes it a folder's), and
 * one that says nothing, locked before records were kept, is not given one
 * by a move. Those locked again since (their epoch has moved on, the lock
 * wrote their record afresh), unlocked, or gone, are let go.
 */
let settling: Promise<number> | null = null;

export function settleLockMoves(): Promise<number> {
  settling ??= settleOnce().finally(() => {
    settling = null;
  });
  return settling;
}

/**
 * Writes one move: what the record says now where this wrote it, null to let
 * it go unwritten, undefined to leave it for another time.
 */
async function settleMove(noteId: string, move: LockMove): Promise<string | null | undefined> {
  const database = db();
  const [note, body] = await Promise.all([database.notes.get(noteId), database.bodies.get(noteId)]);
  if (!note || note.purged || !note.locked || note.keyEpoch !== move.epoch) return null;
  if (!body || body.keyEpoch !== note.keyEpoch || body.throughSeq !== note.lastUpdateSeq) {
    return undefined;
  }
  const recordKey = await recordKeyOf(note);
  const said = await storedLockedBy(note, recordKey);
  if (said.state !== "said" || !moveApplies({ ...move, person: move.person === true }, said.by)) {
    return null;
  }
  const sealed = await sealLockedBy(recordKey, move.to);
  if (!(await editFromStorage(noteId, (doc) => setLockedBy(doc, sealed)))) return undefined;
  // Read back: let go of only once storage says it.
  const now = await storedLockedBy(note, recordKey);
  return now.state === "said" && now.by === move.to ? move.to : undefined;
}

async function settleOnce(): Promise<number> {
  // One window of the app at a time: two writing the same move at once would
  // each find the other's letting go of it, and take it for the note moved
  // back meanwhile.
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks?.request) return locks.request("memoca-lock-moves", () => settleHere());
  return settleHere();
}

async function settleHere(): Promise<number> {
  if (!vault.isUnlocked) return 0;
  const database = db();
  const queued = await lockMoves();
  /** Let go of, with what each record says now where this wrote it. */
  const done = new Map<string, string | null>();
  let written = 0;
  for (const [noteId, move] of Object.entries(queued)) {
    if (!vault.isUnlocked) break;
    // One that cannot be written now (it does not read here) keeps none of
    // the others from being written.
    try {
      const wrote = await settleMove(noteId, move);
      if (wrote === undefined) continue;
      if (wrote !== null) written += 1;
      done.set(noteId, wrote);
    } catch {
      continue;
    }
  }
  if (done.size > 0) {
    await database.transaction("rw", database.meta, async () => {
      const now = await lockMoves();
      for (const [id, wrote] of done) {
        const was = queued[id];
        if (!was) continue;
        const later = now[id];
        if (!later) {
          // Moved back to where it was while this was written: back again.
          if (wrote !== null && wrote !== was.from) {
            now[id] = { from: wrote, to: was.from, epoch: was.epoch, person: was.person };
          }
          continue;
        }
        if (later.to === was.to) delete now[id];
        // Moved again while this was written: from what the record says now.
        else if (wrote !== null && later.epoch === was.epoch) {
          if (later.to === wrote) delete now[id];
          else now[id] = { ...later, from: wrote };
        }
      }
      if (Object.keys(now).length === 0) await database.meta.delete(META.lockMoves);
      else await setMeta(META.lockMoves, now);
    });
  }
  return written;
}

/**
 * Whether the vault vouches for a file row being a locked note's own: sealed,
 * its key opens with the vault, and its sealed name and type open with that
 * key and, for a file sealed since they say which note, say this one
 * ("sealed"). An older file, whose sealed name and type name no note, is
 * the note's on its row's word alone ("row"): the server's to write, so it
 * keeps the file from being copied but gives no leave to copy it.
 */
async function vouchedAs(row: Attachment, noteId: string): Promise<"sealed" | "row" | null> {
  if (!row.locked || !row.wrappedKey || row.noteId !== noteId) return null;
  if (row.status !== "committed" || row.deletedAt !== null) return null;
  try {
    const key = await vault.attachmentKey(row.attachmentId, row.wrappedKey);
    if (!row.metaSealed) return "row";
    const raw = await open(
      key,
      new Uint8Array(row.metaSealed.ct),
      new Uint8Array(row.metaSealed.iv),
      ctx.attachmentMeta(row.attachmentId),
    );
    const meta = JSON.parse(new TextDecoder().decode(raw)) as { noteId?: string };
    if (meta.noteId === undefined) return "row";
    return meta.noteId === noteId ? "sealed" : null;
  } catch {
    return null;
  }
}

/** What a locked note's record said of its files, read here at `mark` (epoch and how far it reached). */
type Indexed = { mark: string; files: string[] };

/** How far the note reaches here: read again once more of it is here. */
const markOf = (body: { keyEpoch: number; throughSeq: number }) =>
  `${body.keyEpoch}:${body.throughSeq}`;

/** Not all of the note here, as far as its row says it reaches: its sealed body, or edits since. */
const behind = (note: Note, body: { keyEpoch: number; throughSeq: number } | undefined) =>
  !body || body.keyEpoch !== note.keyEpoch || body.throughSeq !== note.lastUpdateSeq;

const lockedNotes = () =>
  db()
    .notes.filter((n) => n.locked && !n.purged && Boolean(n.wrappedKey))
    .toArray();

/** What this tab has fetched of each locked note, as far as its row said it reached then. */
const askedFor = new Map<string, string>();

/**
 * Fetches the locked notes not all here, before their records are read
 * ({@link indexSealedFiles}): each once in this tab for how far its row
 * says it reaches, once a fetch of it has gone through, so one that does
 * not come is not asked for again and again. One whose fetch failed is
 * asked for again next time.
 */
export async function fetchLockedNotesBehind(
  fetchBodies: (noteIds: string[]) => Promise<void>,
): Promise<string[]> {
  const database = db();
  const wanted = new Map<string, string>();
  for (const note of await lockedNotes()) {
    if (!behind(note, await database.bodies.get(note.noteId))) continue;
    const mark = `${note.keyEpoch}:${note.lastUpdateSeq}`;
    if (askedFor.get(note.noteId) !== mark) wanted.set(note.noteId, mark);
  }
  if (wanted.size === 0) return [];
  await fetchBodies([...wanted.keys()]);
  for (const [noteId, mark] of wanted) askedFor.set(noteId, mark);
  return [...wanted.keys()];
}

/**
 * One note's record of its files, read, with those it shows that it does
 * not name yet written in (locked before records were kept, or added on a
 * device that keeps none) where the vault vouches for each ({@link vouchedAs}):
 * a plain row is never taken as one, being only what the server says.
 */
async function readAndFill(note: Note): Promise<string[]> {
  const recordKey = await recordKeyOf(note);
  await flushDoc(note.noteId);
  const { files, refs } = await withDocFromStorage(note.noteId, async (doc) => ({
    files: await sealedFilesIn(doc, recordKey),
    refs: attachmentRefs(doc),
  }));
  const own = new Set(files);
  const missing = refs.filter((id) => !own.has(id));
  if (missing.length === 0) return files;
  const vouched: string[] = [];
  const onRowsWord: string[] = [];
  for (const row of await db().attachments.bulkGet(missing)) {
    const said = row ? await vouchedAs(row, note.noteId) : null;
    if (said === "sealed") vouched.push(row!.attachmentId);
    else if (said === "row") onRowsWord.push(row!.attachmentId);
  }
  if (vouched.length + onRowsWord.length === 0) return files;
  const sealed = new Map([
    ...(await sealFiles(recordKey, vouched)),
    ...(await sealFiles(recordKey, onRowsWord, { onRowsWord: true })),
  ]);
  if (!(await editFromStorage(note.noteId, (doc) => addSealedFiles(doc, sealed)))) return files;
  return [...files, ...vouched, ...onRowsWord];
}

let indexing: Promise<boolean> | null = null;

/**
 * Reads what every locked note's record says of its files into this tab
 * (sealed-record's owners), filling in what the vault vouches for on the
 * way ({@link readAndFill}). Each note once on this device for its epoch
 * and how far it reaches, kept in META. True when every locked note here
 * was read: none with its sealed body still to come, nor one that cannot be
 * read. Until then, a plain row is not taken for a file a locked note shows:
 * it may be another locked note's, its record not read yet.
 */
export function indexSealedFiles(): Promise<boolean> {
  indexing ??= indexOnce().finally(() => {
    indexing = null;
  });
  return indexing;
}

async function indexOnce(): Promise<boolean> {
  if (!vault.isUnlocked) return false;
  const database = db();
  const known = await getMeta<Record<string, Indexed>>(META.sealedIndex, {});
  const now: Record<string, Indexed> = {};
  let complete = true;
  for (const note of await lockedNotes()) {
    if (!vault.isUnlocked) return false;
    // All of the note here, as far as its row says it reaches: the edits
    // that name its files come with the rest.
    const body = await database.bodies.get(note.noteId);
    if (!body || behind(note, body)) {
      complete = false;
      continue;
    }
    const mark = markOf(body);
    const kept = known[note.noteId];
    if (kept?.mark === mark) {
      rememberSealedFiles(note.noteId, kept.files);
      now[note.noteId] = kept;
      continue;
    }
    try {
      const files = await readAndFill(note);
      rememberSealedFiles(note.noteId, files);
      now[note.noteId] = { mark, files };
    } catch {
      complete = false;
    }
  }
  if (JSON.stringify(now) !== JSON.stringify(known)) await setMeta(META.sealedIndex, now);
  return complete;
}

/** For tests: as on a device that has read no record yet. */
export async function forgetSealedIndex(): Promise<void> {
  askedFor.clear();
  await db().meta.delete(META.sealedIndex);
}
