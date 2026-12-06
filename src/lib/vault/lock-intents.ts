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

/**
 * For each note set out to lock for a folder's lock, that folder: what its
 * sealed record will say keeps it locked (vault/sealed-record), as the person
 * meant it, not as the server places the note when the lock is finished.
 */
async function intentFolders(): Promise<Record<string, string>> {
  return getMeta<Record<string, string>>(META.lockIntentFolders, {});
}

async function save(intents: Record<string, number>, folders: Record<string, string>) {
  const database = db();
  for (const id of Object.keys(folders)) if (!(id in intents)) delete folders[id];
  if (Object.keys(intents).length === 0) await database.meta.delete(META.lockIntents);
  else await setMeta(META.lockIntents, intents);
  if (Object.keys(folders).length === 0) await database.meta.delete(META.lockIntentFolders);
  else await setMeta(META.lockIntentFolders, folders);
}

/**
 * Written down before any of them is tried: one not reached when the rest
 * stop is finished all the same. `folder`: the folder whose lock they are
 * locked for, as the person last chose it; none for a note's own lock.
 */
export async function intendLocks(noteIds: string[], folder: string | null = null): Promise<void> {
  if (noteIds.length === 0) return;
  const database = db();
  await database.transaction("rw", database.notes, database.meta, async () => {
    const notes = await database.notes.bulkGet(noteIds);
    const intents = await lockIntents();
    const folders = await intentFolders();
    let changed = false;
    for (const note of notes) {
      if (!note || note.locked || note.purged) continue;
      if (intents[note.noteId] !== note.keyEpoch) {
        intents[note.noteId] = note.keyEpoch;
        delete folders[note.noteId];
        changed = true;
      }
      if (folder !== null && folders[note.noteId] !== folder) {
        folders[note.noteId] = folder;
        changed = true;
      }
    }
    if (changed) await save(intents, folders);
  });
}

/** The folder a note this device set out to lock was to be locked for, if any. */
export async function intendedFolder(noteId: string): Promise<string | null> {
  const [intents, folders] = await Promise.all([lockIntents(), intentFolders()]);
  return noteId in intents ? (folders[noteId] ?? null) : null;
}

export async function dropIntents(noteIds: string[]): Promise<void> {
  const database = db();
  await database.transaction("rw", database.meta, async () => {
    const intents = await lockIntents();
    if (!noteIds.some((id) => id in intents)) return;
    for (const id of noteIds) delete intents[id];
    await save(intents, await intentFolders());
  });
}
