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
 * Read before the batch's transaction: a proof is opened with the vault,
 * which is not done inside one.
 */
export async function unlocksToHold(
  rows: readonly RemoteNote[],
  taken: ReadonlySet<string>,
): Promise<Set<string>> {
  const hold = new Set<string>();
  if (TAKE_UNPROVEN_UNLOCKS) return hold;
  for (const row of rows) {
    if (row.purged || row.locked || taken.has(row.noteId)) continue;
    const local = await db().notes.get(row.noteId);
    if (!local?.locked || row.keyEpoch <= local.keyEpoch) continue;
    if (await provenUnlock(row)) continue;
    hold.add(row.noteId);
  }
  return hold;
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

/** The person says the unlock held for this note was theirs: taken as it came. */
export async function takeHeldUnlock(
  noteId: string,
  take: (rows: RemoteNote[]) => Promise<void>,
): Promise<boolean> {
  const entry = (await heldUnlocks())[noteId];
  if (!entry) return false;
  await take([entry.row]);
  return true;
}
