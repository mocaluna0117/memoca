"use client";

import type { ConvexReactClient } from "convex/react";
import { api } from "@convex/_generated/api";
import { vault } from "@/lib/crypto/vault";
import { db, getMeta, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import { purgeLockedBlobs } from "@/lib/media/attachments";
import { plainCopies, relockCopies, settleHeldCopies } from "@/lib/media/relock-copies";
import { stamp } from "@/lib/sync/clock";
import { openDoc, withDetachedDoc } from "@/lib/sync/docs";
import type { SyncEngine } from "@/lib/sync/engine";
import { retireLockedTabs } from "@/lib/quick/locked-tabs";
import { renameFolder } from "@/lib/sync/mutations";
import { attachmentRefs } from "@/lib/sync/ydoc";
import { fetchLockedNotesBehind, indexSealedFiles, settleLockMoves } from "./record-writes";
import { NOTHING_UNCOVERED, lockUncovered, resumeUnlockJob } from "./cascade";
import { settleHeldUnlocks } from "./unlock-proof";
import { lockCoverage, needsLock } from "./model";

export type VaultHealth = {
  /** Folders whose sealed name this vault's key could not open. */
  unreadableFolders: string[];
  /** Locked notes whose key this vault's key could not open. */
  unreadableNotes: string[];
  checkedAt: number;
};

export async function readVaultHealth(): Promise<VaultHealth | null> {
  return getMeta<VaultHealth | null>(META.vaultHealth, null);
}

/**
 * Folders whose name an earlier version sealed. Folder names are plaintext
 * now, so these are moved back as soon as the vault is open.
 */
export async function sealedNameFolders() {
  return db()
    .folders.filter((f) => f.name === null && f.nameSealed !== undefined && !f.purged)
    .toArray();
}

/**
 * Opens every sealed folder name and saves it again in plaintext, through the
 * ordinary rename, so it syncs like any other change and two devices doing it
 * at once simply agree. Names that cannot be opened are left as they are and
 * recorded, never deleted. Returns how many were restored.
 */
let unsealing: Promise<number> | null = null;

export function unsealFolderNames(): Promise<number> {
  // One pass at a time: each rename changes the folders it was started for.
  unsealing ??= unsealOnce().finally(() => {
    unsealing = null;
  });
  return unsealing;
}

async function unsealOnce(): Promise<number> {
  if (!vault.isUnlocked) return 0;
  let restored = 0;
  const unreadable: string[] = [];
  for (const folder of await sealedNameFolders()) {
    let name: string;
    try {
      name = await vault.openFolderName(folder.folderId, folder.nameSealed!);
    } catch {
      unreadable.push(folder.folderId);
      continue;
    }
    await renameFolder(folder.folderId, name);
    restored += 1;
  }
  const health = await readVaultHealth();
  await setMeta(META.vaultHealth, {
    unreadableNotes: health?.unreadableNotes ?? [],
    unreadableFolders: unreadable,
    checkedAt: Date.now(),
  } satisfies VaultHealth);
  return restored;
}

/**
 * Takes the old lock flag off Inbox, which can no longer be locked. Needs no
 * vault; notes locked inside stay locked. Returns whether it did.
 */
export async function clearInboxLock(client: ConvexReactClient): Promise<boolean> {
  const database = db();
  const inbox = await database.folders.where("system").equals("inbox").first();
  if (!inbox || !inbox.locked || inbox.purged) return false;
  if (typeof navigator !== "undefined" && !navigator.onLine) return false;
  const ts = stamp(await deviceId());
  const result = await client.mutation(api.vault.setFolderLock, {
    folderId: inbox.folderId,
    locked: false,
    ts,
  });
  if (result.status !== "ok") return false;
  await database.folders.update(inbox.folderId, { locked: false, ts: { ...inbox.ts, lock: ts } });
  return true;
}

/**
 * Locked notes looked at for copied files: the update they were looked at,
 * and when to look again even so (never, when nothing was left to do).
 */
const copiesChecked = new Map<string, { seq: number; retryAt: number }>();
/** Notes read per pass: each is decrypted in full to find what it shows. */
const COPY_CHECKS_PER_PASS = 5;
/** A note whose copies could not all be made is tried again after this. */
const COPY_RETRY_MS = 10 * 60 * 1000;
/** Where the last pass stopped, so every note gets its turn. */
let copyCursor = "";

/**
 * Gives locked notes their own encrypted copy of any file copied in from
 * another note, which locking left readable on the server (see
 * relock-copies.ts). A note is read again once it has changed, or a while
 * after a copy could not be made; a few per pass, taking turns. Returns how
 * many files now have a copy, and how many do not fit the allowance.
 */
export async function relockCopiedFiles(
  client: ConvexReactClient,
): Promise<{ copied: number; tooLarge: number }> {
  const result = { copied: 0, tooLarge: 0 };
  if (!vault.isUnlocked || (typeof navigator !== "undefined" && !navigator.onLine)) return result;
  const database = db();
  const now = Date.now();
  const due = (
    await database.notes.filter((n) => n.locked && !n.purged && Boolean(n.wrappedKey)).toArray()
  )
    .filter((note) => {
      const seen = copiesChecked.get(note.noteId);
      return !seen || seen.seq !== note.lastUpdateSeq || now >= seen.retryAt;
    })
    .sort((x, y) => (x.noteId < y.noteId ? -1 : 1));
  // Carry on after the note the last pass stopped at.
  const start = due.findIndex((note) => note.noteId > copyCursor);
  const turn = start < 0 ? due : [...due.slice(start), ...due.slice(0, start)];

  let read = 0;
  for (const note of turn) {
    if (read >= COPY_CHECKS_PER_PASS) break;
    // Only a note this device holds in full: one missing updates would be
    // looked at without the files those updates added.
    const body = await database.bodies.get(note.noteId);
    if (!body || body.keyEpoch !== note.keyEpoch || body.throughSeq < note.lastUpdateSeq) continue;
    read += 1;
    copyCursor = note.noteId;
    try {
      const outcome = await relockCopies(client, note.noteId);
      // Closed meanwhile: an empty answer means nothing was read.
      if (!vault.isUnlocked) break;
      result.copied += outcome.copied;
      result.tooLarge += outcome.tooLarge;
      const stuck = outcome.pending + outcome.tooLarge > 0;
      copiesChecked.set(note.noteId, {
        seq: note.lastUpdateSeq,
        // A note it just copied into changes once that edit is sent, and is
        // read once more then; one with copies left is tried again later.
        retryAt: stuck ? Date.now() + COPY_RETRY_MS : Number.POSITIVE_INFINITY,
      });
    } catch {
      if (!vault.isUnlocked) break;
      // A note this key cannot open (the health check reports those): not
      // read again until it changes, so it cannot take every pass's turn.
      copiesChecked.set(note.noteId, {
        seq: note.lastUpdateSeq,
        retryAt: Number.POSITIVE_INFINITY,
      });
    }
  }
  return result;
}

/**
 * Notes that are not locked, looked at for files kept encrypted: the update
 * they were read at, the files they showed then, and, for the ones of those
 * another note keeps encrypted, when to try them again.
 */
const plainChecked = new Map<
  string,
  { seq: number; shows: string[]; sealed: string; retryAt: number }
>();
/** Notes that are not locked read per pass: cheaper than a locked note, but there are more. */
const PLAIN_READS_PER_PASS = 20;
/** Where the last pass over notes that are not locked stopped. */
let plainCursor = "";

/**
 * Gives notes that are not locked their own plaintext copy of any file they
 * show that another note keeps encrypted, which they could not show with
 * the vault closed: one pasted from a locked note, or one whose note was
 * locked since (see relock-copies.ts). What each note shows is read once,
 * and again once it has changed, a few notes per pass, taking turns; a note
 * is copied into when it shows such a file, or a while after a copy could
 * not be made. Returns how many files now have a copy, and how many do not
 * fit the allowance.
 */
export async function plainCopiedFiles(
  client: ConvexReactClient,
): Promise<{ copied: number; tooLarge: number }> {
  const result = { copied: 0, tooLarge: 0 };
  if (!vault.isUnlocked || (typeof navigator !== "undefined" && !navigator.onLine)) return result;
  const database = db();
  // Each file kept encrypted, and the note it belongs to.
  const sealed = new Map(
    (await database.attachments.filter((a) => a.locked && a.deletedAt === null).toArray()).map(
      (a) => [a.attachmentId, a.noteId],
    ),
  );
  if (sealed.size === 0) return result;
  const now = Date.now();
  // Not one in the trash, or in a locked folder (about to be locked): as plainCopies has it.
  const coverage = lockCoverage(await database.folders.toArray());
  const notes = (
    await database.notes
      .filter((n) => !n.locked && !n.purged && n.deletedAt === null && !needsLock(n, coverage))
      .toArray()
  ).sort((x, y) => (x.noteId < y.noteId ? -1 : 1));
  // Carry on after the note the last pass stopped reading at.
  const start = notes.findIndex((note) => note.noteId > plainCursor);
  const turn = start < 0 ? notes : [...notes.slice(start), ...notes.slice(0, start)];

  let read = 0;
  let tried = 0;
  for (const note of turn) {
    let seen = plainChecked.get(note.noteId);
    if (!seen || seen.seq !== note.lastUpdateSeq) {
      if (read >= PLAIN_READS_PER_PASS) continue;
      // Only a note this device holds in full, as for locked notes.
      const body = await database.bodies.get(note.noteId);
      if (!body || body.keyEpoch !== note.keyEpoch || body.throughSeq < note.lastUpdateSeq)
        continue;
      read += 1;
      plainCursor = note.noteId;
      let shows: string[];
      try {
        shows = await withDetachedDoc(note.noteId, (doc) => attachmentRefs(doc));
      } catch {
        continue;
      }
      seen = { seq: note.lastUpdateSeq, shows, sealed: "", retryAt: 0 };
      plainChecked.set(note.noteId, seen);
    }
    const foreign = seen.shows.filter((id) => {
      const owner = sealed.get(id);
      return owner !== undefined && owner !== note.noteId;
    });
    if (foreign.length === 0) continue;
    // Tried already with these very files, and nothing has changed since.
    const key = foreign.join(" ");
    if (seen.sealed === key && now < seen.retryAt) continue;
    if (tried >= COPY_CHECKS_PER_PASS) continue;
    tried += 1;
    try {
      const outcome = await plainCopies(client, note.noteId);
      if (!vault.isUnlocked) break;
      result.copied += outcome.copied;
      result.tooLarge += outcome.tooLarge;
      const stuck = outcome.pending + outcome.tooLarge > 0;
      // A note it just copied into changes once that edit is sent, and is
      // read once more then.
      seen.sealed = key;
      seen.retryAt = stuck ? Date.now() + COPY_RETRY_MS : Number.POSITIVE_INFINITY;
    } catch {
      if (!vault.isUnlocked) break;
      seen.sealed = key;
      seen.retryAt = Date.now() + COPY_RETRY_MS;
    }
  }
  return result;
}

/**
 * Tries every locked note's key with this vault's key, and records the ones
 * it cannot open. Nothing is deleted: a note locked under a key that was
 * never saved (an earlier bug could do that) stays for the person to decide.
 */
export async function checkVaultHealth(): Promise<VaultHealth | null> {
  if (!vault.isUnlocked) return null;
  const database = db();
  const unreadableNotes: string[] = [];
  for (const note of await database.notes.filter((n) => n.locked && !n.purged).toArray()) {
    if (!note.wrappedKey) {
      unreadableNotes.push(note.noteId);
      continue;
    }
    try {
      await vault.noteKey(note.noteId, note.keyEpoch, note.wrappedKey);
    } catch {
      unreadableNotes.push(note.noteId);
    }
  }
  const previous = await readVaultHealth();
  const health: VaultHealth = {
    unreadableNotes,
    unreadableFolders: previous?.unreadableFolders ?? [],
    checkedAt: Date.now(),
  };
  await setMeta(META.vaultHealth, health);
  return health;
}

/**
 * Seals each locked note this device can read again, as one snapshot, and
 * puts it on the server in place of all it has for the note: once a device,
 * for each key the note is locked under. A copy on the server that a device
 * could not read (a new one, with nothing of the note yet: one note locked
 * on 2026-10-01 would not open in the desktop app, nor on any new device,
 * while it opened where it was written) is replaced by one that can be.
 * A note this device cannot read, is behind on, or has edits of still to
 * send is left for another time; so is one open here, whose document can
 * lack what another tab of this device wrote.
 */
export async function resealLockedNotes(engine: SyncEngine | null): Promise<number> {
  if (!engine || !vault.isUnlocked) return 0;
  const database = db();
  const done = await getMeta<Record<string, number>>(META.resealed, {});
  let resealed = 0;
  for (const note of await database.notes.filter((n) => n.locked && !n.purged).toArray()) {
    if (!vault.isUnlocked) break;
    if (done[note.noteId] === note.keyEpoch || openDoc(note.noteId)) continue;
    // Read here first: compact seals what this device has, which has to be all of it.
    const readable = await withDetachedDoc(note.noteId, () => true).catch(() => false);
    if (!readable) continue;
    if (!(await engine.compact(note.noteId).catch(() => false))) continue;
    done[note.noteId] = note.keyEpoch;
    await setMeta(META.resealed, done);
    resealed += 1;
  }
  return resealed;
}

export type RepairReport = {
  inboxUnlocked: boolean;
  namesRestored: number;
  /** Notes this device had set out to lock, locked now. */
  notesLocked: number;
  /** Plaintext notes inside a locked folder this device did not set out to lock, left for the person: their names. */
  notesLeftUnlocked: string[];
  unlockResumed: boolean;
  /** Notes an unlock taken up again left locked for having no record of its lock: to ask the person about, by folder. */
  unrecordedAsks: { folderId: string; noteIds: string[] }[];
  /** Unlocks held here, proven now with the vault open, and taken. */
  unlocksTaken: number;
  /** Held unlocks no proof of the person's came with: the notes (vault/unlock-proof). */
  unlocksUnproven: string[];
  /** Files copied into locked notes that now have an encrypted copy there. */
  copiesLocked: number;
  /** Files copied into locked notes whose copy does not fit the allowance. */
  copiesTooLarge: number;
  /** Encrypted files shown by notes that are not locked that now have a plaintext copy there. */
  plainCopies: number;
  /** Encrypted files shown by notes that are not locked whose copy does not fit the allowance. */
  plainCopiesTooLarge: number;
  /** Quick note tabs deleted as the notes saved from them are locked (lib/quick/locked-tabs). */
  tabsRetired: number;
  unreadable: number;
};

let repairing: Promise<RepairReport> | null = null;

/**
 * Everything that puts right what earlier versions left behind, in one pass:
 * run whenever the vault opens, the network returns or sync settles. Safe to
 * run any number of times; one pass at a time.
 */
export function repairLocks(
  client: ConvexReactClient,
  engine: SyncEngine | null,
): Promise<RepairReport> {
  repairing ??= (async () => {
    const report: RepairReport = {
      inboxUnlocked: false,
      namesRestored: 0,
      notesLocked: 0,
      notesLeftUnlocked: [],
      unlockResumed: false,
      unrecordedAsks: [],
      unlocksTaken: 0,
      unlocksUnproven: [],
      copiesLocked: 0,
      copiesTooLarge: 0,
      plainCopies: 0,
      plainCopiesTooLarge: 0,
      tabsRetired: 0,
      unreadable: 0,
    };
    await purgeLockedBlobs().catch(() => 0);
    await settleHeldCopies(engine?.current ?? null).catch(() => 0);
    report.inboxUnlocked = await clearInboxLock(client).catch(() => false);
    // Before the copies below: a tab's pictures added to its locked note get theirs in this pass.
    report.tabsRetired = await retireLockedTabs(client).catch(() => 0);
    // Quick note tabs put into another: deleted for good where that did not
    // get through, and what another device's deletion left here made tabs.
    await import("@/lib/quick/merge")
      .then(({ settleMergePurges }) => settleMergePurges(client))
      .catch(() => undefined);
    await import("@/lib/quick/rescue")
      .then(({ settleRescues }) => settleRescues())
      .catch(() => undefined);
    if (!vault.isUnlocked) return report;
    // First: what is held of the notes below is what the rest goes on.
    if (engine) {
      const unlocks = await settleHeldUnlocks((rows) => engine.takeUnlocks(rows)).catch(() => null);
      report.unlocksTaken = unlocks?.taken ?? 0;
      report.unlocksUnproven = unlocks?.unproven ?? [];
    }
    report.namesRestored = await unsealFolderNames();
    // Locked notes the person moved while the vault was closed: their records say so before any unlock goes by them.
    await settleLockMoves().catch(() => 0);
    const resumed = await resumeUnlockJob(client, engine).catch(() => null);
    report.unlockResumed = Boolean(resumed && resumed.total > 0 && resumed.pending.length === 0);
    report.unrecordedAsks = resumed?.asks ?? [];
    const uncovered = await lockUncovered(client, engine).catch(() => NOTHING_UNCOVERED);
    report.notesLocked = uncovered.finished;
    report.notesLeftUnlocked = uncovered.left;
    // Before the copies: every locked note's record read, and filled in, so
    // that none of its files is copied as another's, nor from a plain row.
    // Those not all here are fetched first: until then none is read.
    if (engine) {
      await fetchLockedNotesBehind((noteIds) => engine.fetchBodies(noteIds)).catch(() => []);
    }
    await indexSealedFiles().catch(() => false);
    const copies = await relockCopiedFiles(client).catch(() => ({ copied: 0, tooLarge: 0 }));
    report.copiesLocked = copies.copied;
    report.copiesTooLarge = copies.tooLarge;
    const plain = await plainCopiedFiles(client).catch(() => ({ copied: 0, tooLarge: 0 }));
    report.plainCopies = plain.copied;
    report.plainCopiesTooLarge = plain.tooLarge;
    report.unreadable = (await checkVaultHealth())?.unreadableNotes.length ?? 0;
    await resealLockedNotes(engine).catch(() => 0);
    return report;
  })().finally(() => {
    repairing = null;
  });
  return repairing;
}
