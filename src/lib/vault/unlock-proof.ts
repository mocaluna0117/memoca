"use client";

import { vault } from "@/lib/crypto/vault";
import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import type { PullBatch } from "@/lib/sync/apply";

/**
 * A lock is taken off by sending the note in plaintext, so whether a note is
 * locked is the server's to say: one it says another device unlocked, a
 * device took as unlocked. It then showed what the server sent as the note,
 * and sent what the person typed, and the open note itself, in plaintext.
 *
 * So the device that takes a lock off seals that it did, under the vault,
 * for the note and the epoch it is unlocked at (vault.sealUnlockProof). The
 * person's other devices take an unlock of a note they hold locked only with
 * that proof, which only a vault of theirs can make. Until then, or without
 * one, the note stays locked here as it was, its row held: nothing of what
 * the server sends for it is taken, and it is checked again once the vault
 * is open here.
 */

type RemoteNote = PullBatch["notes"][number];

/**
 * Whether an unlock with no proof this vault opens is taken all the same.
 * Off: it is held, and the person asked on the note whether the unlock was
 * theirs. Unlocks from before proofs come only from devices that have not
 * loaded the page since (the server refuses an unlock without one).
 */
export const TAKE_UNPROVEN_UNLOCKS = false;

/** An unlock held here: the row as it came, and whether it was checked with the vault open and found wanting. */
export type HeldUnlock = { row: RemoteNote; checked: boolean };

export async function heldUnlocks(): Promise<Record<string, HeldUnlock>> {
  return getMeta<Record<string, HeldUnlock>>(META.heldUnlocks, {});
}

/** Holds an unlock not taken here; a later one of the same note takes its place. */
export async function holdUnlock(row: RemoteNote, checked = false): Promise<void> {
  const held = await heldUnlocks();
  const before = held[row.noteId];
  if (before && before.row.keyEpoch > row.keyEpoch) return;
  held[row.noteId] = {
    row,
    checked: checked || (before?.checked === true && before.row.keyEpoch === row.keyEpoch),
  };
  await setMeta(META.heldUnlocks, held);
}

/** Lets go of the unlocks held for these notes: at or under `epoch` when given (the note has moved past them). */
export async function letGoHeld(noteIds: string[], epoch?: number): Promise<void> {
  const held = await heldUnlocks();
  let changed = false;
  for (const id of noteIds) {
    const entry = held[id];
    if (!entry || (epoch !== undefined && entry.row.keyEpoch > epoch)) continue;
    delete held[id];
    changed = true;
  }
  if (!changed) return;
  if (Object.keys(held).length === 0) await db().meta.delete(META.heldUnlocks);
  else await setMeta(META.heldUnlocks, held);
}

/**
 * Locked notes deleted here (purged, or said by the server to be gone), with
 * the epoch they were locked at. Their ids are never made again, so a row
 * under one that is not locked is not the note's: held, as an unlock with
 * no proof is. Kept apart from the notes, which a deletion takes.
 */
export async function lockMarks(): Promise<Record<string, number>> {
  return getMeta<Record<string, number>>(META.lockMarks, {});
}

/** Marks the locked ones among notes about to be deleted here. */
export async function markDeletedLocked(
  notes: readonly ({ noteId: string; locked: boolean; keyEpoch: number } | undefined)[],
): Promise<void> {
  const locked = notes.filter((note) => note?.locked);
  if (locked.length === 0) return;
  const marks = await lockMarks();
  for (const note of locked)
    marks[note!.noteId] = Math.max(marks[note!.noteId] ?? 0, note!.keyEpoch);
  await setMeta(META.lockMarks, marks);
}

/** Whether `row` is this vault's unlock of its note: false with the vault closed. */
export async function provenUnlock(row: RemoteNote): Promise<boolean> {
  if (!vault.isUnlocked || !row.unlockProof) return false;
  try {
    return await vault.checkUnlockProof(row.noteId, row.keyEpoch, row.unlockProof);
  } catch {
    return false;
  }
}

/**
 * Of a batch's note rows, those that would take the lock off a note this
 * device holds locked, and are not to be taken: neither `taken` (proven
 * already, or said by the person to be theirs) nor proven by this vault.
 * Each with whether it was checked, the vault open: if so, the note asks at
 * once. Read before the batch's transaction: a proof is opened with the
 * vault, which is not done inside one. (A row under the id of a locked note
 * deleted here is held inside it: see lockMarks.) Those found proven are
 * added to `proven`: one not among them that would take the lock off a
 * note locked here by the time the transaction reads it (locked here in
 * between) is held there (see {@link heldInBatch}).
 */
export async function unlocksToHold(
  rows: readonly RemoteNote[],
  taken: ReadonlySet<string>,
  proven: Set<string> = new Set(),
): Promise<Map<string, boolean>> {
  const hold = new Map<string, boolean>();
  if (TAKE_UNPROVEN_UNLOCKS) return hold;
  for (const row of rows) {
    if (row.purged || row.locked || taken.has(row.noteId)) continue;
    const local = await db().notes.get(row.noteId);
    if (!local?.locked || row.keyEpoch <= local.keyEpoch) continue;
    const checked = vault.isUnlocked;
    if (await provenUnlock(row)) {
      proven.add(row.noteId);
      continue;
    }
    hold.set(row.noteId, checked);
  }
  return hold;
}

/**
 * Whether a note row, read inside the batch's transaction, would take the
 * lock off a note this device holds locked (`local`, as read there) with no
 * proof looked at: the note was locked here after {@link unlocksToHold}
 * read it. Held then, unchecked, for the proof to be looked at later.
 */
export function heldInBatch(
  row: RemoteNote,
  local: { locked: boolean; keyEpoch: number } | undefined,
  taken: ReadonlySet<string>,
  proven: ReadonlySet<string>,
): boolean {
  if (TAKE_UNPROVEN_UNLOCKS || row.purged || row.locked) return false;
  if (taken.has(row.noteId) || proven.has(row.noteId)) return false;
  return local?.locked === true && row.keyEpoch > local.keyEpoch;
}

/** What {@link settleHeldUnlocks} did. */
export type HeldOutcome = {
  /** Unlocks proven now, and taken. */
  taken: number;
  /** Held unlocks no proof of the person's came with: the notes, to ask about. */
  unproven: string[];
};

/**
 * Checks the unlocks held here again, with the vault open: those proven are
 * taken (`take`, the sync engine's), those of notes that have moved on since
 * are let go, and the rest are marked as checked, for the note to ask.
 */
export async function settleHeldUnlocks(
  take: (rows: RemoteNote[]) => Promise<void>,
): Promise<HeldOutcome> {
  const outcome: HeldOutcome = { taken: 0, unproven: [] };
  if (!vault.isUnlocked) return outcome;
  const held = await heldUnlocks();
  const proven: RemoteNote[] = [];
  const gone: string[] = [];
  for (const [noteId, entry] of Object.entries(held)) {
    const local = await db().notes.get(noteId);
    if (!local?.locked || local.keyEpoch >= entry.row.keyEpoch) {
      gone.push(noteId);
    } else if (await provenUnlock(entry.row)) {
      proven.push(entry.row);
    } else {
      if (!entry.checked) await holdUnlock(entry.row, true);
      outcome.unproven.push(noteId);
    }
  }
  if (gone.length > 0) await letGoHeld(gone);
  if (proven.length > 0) {
    await take(proven);
    outcome.taken = proven.length;
  }
  return outcome;
}

/**
 * As {@link settleHeldUnlocks}, for one note, as the person asks to take its
 * lock off here and the server answers that it is off already: taken if
 * proven ("taken"); otherwise left held, and marked checked for the note to
 * ask ("held"). "none": no unlock of it is held.
 */
export async function settleHeldUnlock(
  noteId: string,
  take: ((rows: RemoteNote[]) => Promise<void>) | null,
): Promise<"none" | "taken" | "held"> {
  const entry = (await heldUnlocks())[noteId];
  if (!entry) return "none";
  const local = await db().notes.get(noteId);
  if (!local?.locked || local.keyEpoch >= entry.row.keyEpoch) {
    await letGoHeld([noteId]);
    return "none";
  }
  if (take && (await provenUnlock(entry.row))) {
    await take([entry.row]);
    return "taken";
  }
  if (!entry.checked && vault.isUnlocked) await holdUnlock(entry.row, true);
  return "held";
}

/** The person says the unlock held for this note was theirs: taken as it came. */
export async function takeHeldUnlock(
  noteId: string,
  take: (rows: RemoteNote[]) => Promise<void>,
): Promise<boolean> {
  const entry = (await heldUnlocks())[noteId];
  if (!entry) return false;
  // Only over the note held locked here, at an epoch the unlock is past.
  const local = await db().notes.get(noteId);
  if (!local?.locked || local.keyEpoch >= entry.row.keyEpoch) {
    await letGoHeld([noteId]);
    return false;
  }
  await take([entry.row]);
  return true;
}
