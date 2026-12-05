"use client";

import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";

/**
 * Notes this device set out to lock, each with the epoch it had then: a
 * folder's lock, a move into a locked folder, a note locked by hand. What
 * the repair pass may finish without asking (vault/cascade lockUncovered),
 * as nothing else may be: a plaintext note found inside a locked folder is
 * otherwise only what the server says is there, and locking it here would
 * seal the server's text as the person's.
 *
 * Kept on the device, out of the server's reach. Locked since, here or
 * elsewhere, a note's epoch has moved on and its entry counts for nothing.
 */
export async function lockIntents(): Promise<Record<string, number>> {
  return getMeta<Record<string, number>>(META.lockIntents, {});
}

/** Written down before any of them is tried: one not reached when the rest stop is finished all the same. */
export async function intendLocks(noteIds: string[]): Promise<void> {
  if (noteIds.length === 0) return;
  const notes = await db().notes.bulkGet(noteIds);
  const intents = await lockIntents();
  let changed = false;
  for (const note of notes) {
    if (!note || note.locked || note.purged || intents[note.noteId] === note.keyEpoch) continue;
    intents[note.noteId] = note.keyEpoch;
    changed = true;
  }
  if (changed) await setMeta(META.lockIntents, intents);
}

export async function dropIntents(noteIds: string[]): Promise<void> {
  const intents = await lockIntents();
  if (!noteIds.some((id) => id in intents)) return;
  for (const id of noteIds) delete intents[id];
  if (Object.keys(intents).length === 0) await db().meta.delete(META.lockIntents);
  else await setMeta(META.lockIntents, intents);
}
