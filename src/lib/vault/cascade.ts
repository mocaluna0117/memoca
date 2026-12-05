"use client";

import type { ConvexReactClient } from "convex/react";
import { api } from "@convex/_generated/api";
import { VaultLockedError, vault } from "@/lib/crypto/vault";
import { db, getMeta, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import { stamp } from "@/lib/sync/clock";
import type { Stamp } from "@/lib/types";
import { flushAll } from "@/lib/sync/docs";
import type { SyncEngine } from "@/lib/sync/engine";
import { lockNote, unlockNote, uploadsUnderWay } from "./actions";
import { noteName } from "@/lib/note-name";
import { lockCoverage, needsLock, planFolderLock, planFolderUnlock } from "./model";

export type CascadeResult = {
  total: number;
  done: number;
  /** Notes that could not be changed this time, and why. */
  pending: { noteId: string; reason: string }[];
  /** Stopped part way: the vault closed, or the network went. */
  aborted?: "vaultClosed" | "offline";
  /** The folder's own flag could not be changed; nothing else was tried. */
  failed?: string;
  /** Unlocking only: notes left locked on purpose. */
  kept?: number;
  /**
   * Locking only: files copied in from other notes that could not be given
   * an encrypted copy yet, and are still readable where they are.
   */
  copiesLeft?: number;
};

/** Filled in by {@link changeNote} as it locks notes. */
export type LockReport = { copiesLeft: number };

type Progress = (done: number, total: number) => void;

/** A folder unlock not yet finished, resumed on this device only. */
/**
 * A folder's unlock left part way: the notes still to do, and the stamp the
 * folder's lock was taken off with. Locked again since (or said to be, and
 * then unlocked again, by anyone), the stamp differs and the job is let go:
 * resumed after a lock, it took off the lock the person had put back.
 */
type UnlockJob = { folderId: string; noteIds: string[]; lockTs?: Stamp };

const sameStamp = (a: Stamp | undefined, b: Stamp | undefined) =>
  a !== undefined && b !== undefined && a.t === b.t && a.d === b.d;

/**
 * The folder unlocks this device left part way, one for each folder. Kept
 * as one once (an older version's): a second folder's unlock then took its
 * place, and the first folder's notes left locked were never finished.
 */
async function readJobs(): Promise<UnlockJob[]> {
  const kept = await getMeta<UnlockJob | UnlockJob[] | null>(META.unlockJob, null);
  if (!kept) return [];
  return Array.isArray(kept) ? kept : [kept];
}

class CascadeAbort extends Error {
  constructor(readonly reason: "vaultClosed" | "offline") {
    super(reason);
  }
}

/**
 * One cascade at a time across tabs, sharing with the repair pass: two of
 * them working through the same notes would only get in each other's way.
 */
async function exclusive<T>(fn: () => Promise<T>, ifAvailable = false): Promise<T | null> {
  if (typeof navigator === "undefined" || !navigator.locks) return fn();
  return navigator.locks.request("memoca-vault-cascade", { ifAvailable }, (lock) =>
    lock ? fn() : null,
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until a note is ready to be swapped: every local edit written and
 * pushed, and this device caught up with every update the server has.
 * Returns whether it got there within the time allowed.
 */
async function settle(
  engine: SyncEngine | null,
  noteId: string,
  direction: "lock" | "unlock",
  timeoutMs = 10_000,
) {
  await flushAll();
  engine?.kick(0);
  const database = db();
  const deadline = Date.now() + timeoutMs;
  let fetched = false;
  while (Date.now() < deadline) {
    const [note, body, unpushed, queued, uploading] = await Promise.all([
      database.notes.get(noteId),
      database.bodies.get(noteId),
      database.updates.where("noteId").equals(noteId).filter((u) => u.pushed === 0).count(),
      database.outbox.filter((op) => op.entityId === noteId).count(),
      // Its files on their way. A lock waits for the plain ones only: the
      // server refuses to lock a note while one is only reserved, and
      // encrypted ones, such as the copies a lock makes, do not hold it up.
      // An unlock waits for all of them: it turns back only stored files.
      uploadsUnderWay(noteId, direction === "lock"),
    ]);
    const behind = !note || !body || body.throughSeq < note.lastUpdateSeq;
    if (!behind && unpushed === 0 && queued === 0 && uploading === 0) return true;
    if (behind && !fetched && engine) {
      fetched = true;
      void engine.fetchBodies([noteId]).catch(() => undefined);
    }
    await sleep(250);
  }
  return false;
}

/** Reasons that clear up once the note has synced, so worth another try. */
const TRANSIENT = new Set(["behind", "unsent", "uploadPending", "attachmentsNotCovered", "epochMismatch"]);

/**
 * Locks or unlocks one note, fixing what can be fixed along the way: waiting
 * for sync, or compacting a note with too many update rows. Returns null when
 * done, or the reason it is still pending.
 */
export async function changeNote(
  client: ConvexReactClient,
  engine: SyncEngine | null,
  noteId: string,
  direction: "lock" | "unlock",
  origin: "note" | "folder",
  report?: LockReport,
): Promise<string | null> {
  let reason = "unknown";
  // Before anything can stop it: what is left is finished by the repair pass.
  if (direction === "lock") await intendLock(noteId);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!vault.isUnlocked) throw new CascadeAbort("vaultClosed");
    if (typeof navigator !== "undefined" && !navigator.onLine) throw new CascadeAbort("offline");
    let outcome;
    try {
      outcome =
        direction === "lock"
          ? await lockNote(client, noteId, { origin })
          : await unlockNote(client, noteId);
    } catch (cause) {
      if (cause instanceof VaultLockedError) throw new CascadeAbort("vaultClosed");
      // A failed fetch of an attachment or an upload: the network is gone.
      if (cause instanceof TypeError) throw new CascadeAbort("offline");
      throw cause;
    }
    if (outcome.status === "ok") {
      if (report) report.copiesLeft += outcome.copiesLeft ?? 0;
      // Locked now: no folder's unlock left part way takes it off again.
      if (direction === "lock") {
        await dropFromJobs([noteId]);
        await dropIntents([noteId]);
      }
      return null;
    }
    reason = outcome.reason;
    if (reason === "alreadyLocked" || reason === "notLocked" || reason === "unknownNote") {
      if (direction === "lock") await dropIntents([noteId]);
      return null;
    }
    if (reason === "vaultLocked") throw new CascadeAbort("vaultClosed");
    if (reason === "compactFirst" && engine) {
      await engine.compact(noteId).catch(() => undefined);
      continue;
    }
    if (TRANSIENT.has(reason)) {
      await settle(engine, noteId, direction);
      continue;
    }
    return reason;
  }
  return reason;
}

async function runNotes(
  client: ConvexReactClient,
  engine: SyncEngine | null,
  noteIds: string[],
  direction: "lock" | "unlock",
  onProgress?: Progress,
): Promise<Pick<CascadeResult, "done" | "pending" | "aborted" | "copiesLeft">> {
  const pending: CascadeResult["pending"] = [];
  const report: LockReport = { copiesLeft: 0 };
  let done = 0;
  for (const [index, noteId] of noteIds.entries()) {
    try {
      const reason = await changeNote(client, engine, noteId, direction, "folder", report);
      if (reason) pending.push({ noteId, reason });
      else done += 1;
    } catch (cause) {
      if (!(cause instanceof CascadeAbort)) throw cause;
      for (const rest of noteIds.slice(index)) pending.push({ noteId: rest, reason: cause.reason });
      return { done, pending, aborted: cause.reason, copiesLeft: report.copiesLeft };
    }
    onProgress?.(index + 1, noteIds.length);
  }
  return { done, pending, copiesLeft: report.copiesLeft };
}

/**
 * Locks a folder: its flag first, then every plaintext note inside, so that a
 * note left over by an interruption is found and locked by the repair pass.
 * Holds the vault open throughout.
 */
export async function lockFolder(
  client: ConvexReactClient,
  engine: SyncEngine | null,
  folderId: string,
  onProgress?: Progress,
): Promise<CascadeResult> {
  const result = await exclusive(async (): Promise<CascadeResult> => {
    const release = vault.hold();
    try {
      if (!navigator.onLine) return { total: 0, done: 0, pending: [], aborted: "offline" };
      const database = db();
      const folder = await database.folders.get(folderId);
      if (!folder) return { total: 0, done: 0, pending: [], failed: "unknownFolder" };
      const ts = stamp(await deviceId());
      const flag = await client.mutation(api.vault.setFolderLock, { folderId, locked: true, ts });
      if (flag.status !== "ok") return { total: 0, done: 0, pending: [], failed: flag.reason };
      await database.folders.update(folderId, { locked: true, ts: { ...folder.ts, lock: ts } });
      // An unlock of it left part way is undone by this lock, not to be finished.
      await saveJob(folderId, []);

      const noteIds = planFolderLock(folderId, await database.folders.toArray(), await database.notes.toArray());
      onProgress?.(0, noteIds.length);
      const run = await runNotes(client, engine, noteIds, "lock", onProgress);
      return { total: noteIds.length, ...run };
    } finally {
      release();
    }
  });
  return result ?? { total: 0, done: 0, pending: [], failed: "busy" };
}

/**
 * Takes a folder's lock off: its flag first, then only the notes that lock
 * alone protected. Notes locked by hand, or still covered by another lock,
 * stay locked. What is left undone is remembered on this device and finished
 * the next time the vault opens here.
 */
export async function unlockFolder(
  client: ConvexReactClient,
  engine: SyncEngine | null,
  folderId: string,
  onProgress?: Progress,
): Promise<CascadeResult> {
  const result = await exclusive(async (): Promise<CascadeResult> => {
    const release = vault.hold();
    try {
      if (!navigator.onLine) return { total: 0, done: 0, pending: [], aborted: "offline" };
      const database = db();
      const folder = await database.folders.get(folderId);
      if (!folder) return { total: 0, done: 0, pending: [], failed: "unknownFolder" };
      // Planned while the flag is still on: that is what tells a note the
      // folder locked apart from one locked by hand.
      const plan = planFolderUnlock(folderId, await database.folders.toArray(), await database.notes.toArray());

      const ts = stamp(await deviceId());
      const flag = await client.mutation(api.vault.setFolderLock, { folderId, locked: false, ts });
      if (flag.status !== "ok") return { total: 0, done: 0, pending: [], failed: flag.reason };
      await database.folders.update(folderId, { locked: false, ts: { ...folder.ts, lock: ts } });
      await saveJob(folderId, plan.unlock, ts);

      onProgress?.(0, plan.unlock.length);
      const run = await runNotes(client, engine, plan.unlock, "unlock", onProgress);
      await saveJob(folderId, run.pending.map((p) => p.noteId), ts);
      return { total: plan.unlock.length, kept: plan.keep.length, ...run };
    } finally {
      release();
    }
  });
  return result ?? { total: 0, done: 0, pending: [], failed: "busy" };
}

/** What is left of a folder's unlock, beside the other folders'; none, the folder's taken out. */
async function saveJob(folderId: string, remaining: string[], lockTs?: Stamp) {
  const others = (await readJobs()).filter((job) => job.folderId !== folderId);
  await writeJobs(remaining.length > 0 ? [...others, { folderId, noteIds: remaining, lockTs }] : others);
}

async function writeJobs(jobs: UnlockJob[]) {
  if (jobs.length === 0) await db().meta.delete(META.unlockJob);
  else await setMeta(META.unlockJob, jobs);
}

/** Takes notes out of every folder's unlock left part way: locked again, by hand. */
async function dropFromJobs(noteIds: string[]) {
  const jobs = await readJobs();
  if (jobs.length === 0) return;
  const gone = new Set(noteIds);
  await writeJobs(
    jobs
      .map((job) => ({ ...job, noteIds: job.noteIds.filter((id) => !gone.has(id)) }))
      .filter((job) => job.noteIds.length > 0),
  );
}

/** Finishes the folder unlocks this device left part way: all of them, as one result. */
export async function resumeUnlockJob(
  client: ConvexReactClient,
  engine: SyncEngine | null,
): Promise<CascadeResult | null> {
  const jobs = await readJobs();
  if (jobs.length === 0 || !vault.isUnlocked) return null;
  return exclusive(async () => {
    const release = vault.hold();
    try {
      const database = db();
      const folders = await database.folders.toArray();
      const coverage = lockCoverage(folders);
      const total: CascadeResult = { total: 0, done: 0, pending: [] };
      let tried = false;
      for (const job of jobs) {
        // Locked again meanwhile, here or elsewhere: nothing left to undo.
        // Nor if its lock has changed since in any way (or the job is from
        // before the stamp was kept): finishing it took off a lock put back.
        const folder = folders.find((f) => f.folderId === job.folderId);
        if (coverage.has(job.folderId) || !folder || !sameStamp(folder.ts.lock, job.lockTs)) {
          await saveJob(job.folderId, []);
          continue;
        }
        const notes = await Promise.all(job.noteIds.map((id) => database.notes.get(id)));
        const still = notes
          .filter((note) => note && note.locked && !note.purged && !needsCover(note.folderId, coverage))
          .map((note) => note!.noteId);
        tried = true;
        const run = await runNotes(client, engine, still, "unlock");
        await saveJob(job.folderId, run.pending.map((p) => p.noteId), job.lockTs);
        total.total += still.length;
        total.done += run.done;
        total.pending.push(...run.pending);
        if (run.aborted) total.aborted = run.aborted;
      }
      return tried ? total : null;
    } finally {
      release();
    }
  }, true);
}

const needsCover = (folderId: string | null, coverage: Map<string, string>) =>
  folderId !== null && coverage.has(folderId);

/**
 * Notes this device set out to lock (by a folder's lock, a move into a
 * locked folder, or by hand), each with the epoch it had then. Locked
 * since, here or elsewhere, its epoch has moved on and the entry counts for
 * nothing.
 */
async function readIntents(): Promise<Record<string, number>> {
  return getMeta<Record<string, number>>(META.lockIntents, {});
}

async function intendLock(noteId: string): Promise<void> {
  const note = await db().notes.get(noteId);
  if (!note || note.locked) return;
  const intents = await readIntents();
  if (intents[noteId] === note.keyEpoch) return;
  await setMeta(META.lockIntents, { ...intents, [noteId]: note.keyEpoch });
}

async function dropIntents(noteIds: string[]): Promise<void> {
  const intents = await readIntents();
  if (!noteIds.some((id) => id in intents)) return;
  const kept = { ...intents };
  for (const id of noteIds) delete kept[id];
  if (Object.keys(kept).length === 0) await db().meta.delete(META.lockIntents);
  else await setMeta(META.lockIntents, kept);
}

/** What {@link lockUncovered} did, and left. */
export type UncoveredResult = {
  /** Notes this device had set out to lock, locked now. */
  finished: number;
  /** Never locked, written in plaintext elsewhere, locked now: their names. */
  arrived: string[];
  /** Locked before and found unlocked, not locked again: their names. */
  left: string[];
};

export const NOTHING_UNCOVERED: UncoveredResult = { finished: 0, arrived: [], left: [] };

/**
 * Locks the plaintext notes inside a locked folder that can be locked
 * without asking: those this device set out to lock and did not finish (a
 * folder's lock cut short), and those never locked, written in plaintext on
 * a device that did not know of the lock yet. Skipped while another cascade
 * runs.
 *
 * A note locked before (its epoch past 0) and found unlocked is left as it
 * is, read only, for the person to look at: that it was unlocked elsewhere
 * is only what the server says, and what it holds then is what the server
 * sent. Locked here, a new key would seal the server's text as theirs.
 */
export async function lockUncovered(
  client: ConvexReactClient,
  engine: SyncEngine | null,
): Promise<UncoveredResult> {
  if (!vault.isUnlocked || (typeof navigator !== "undefined" && !navigator.onLine)) {
    return NOTHING_UNCOVERED;
  }
  const result = await exclusive(async (): Promise<UncoveredResult> => {
    const database = db();
    const coverage = lockCoverage(await database.folders.toArray());
    const notes = await database.notes.toArray();
    const intents = await readIntents();
    // Entries for notes locked since, gone, or moved on: let go.
    const stale = Object.keys(intents).filter((id) => {
      const note = notes.find((n) => n.noteId === id);
      return !note || note.locked || note.purged || note.keyEpoch !== intents[id];
    });
    if (stale.length > 0) await dropIntents(stale);

    const uncovered = notes.filter((note) => needsLock(note, coverage));
    const mine = uncovered.filter((note) => intents[note.noteId] === note.keyEpoch);
    const arrived = uncovered.filter((note) => !mine.includes(note) && note.keyEpoch === 0);
    const left = uncovered.filter((note) => !mine.includes(note) && !arrived.includes(note));
    const nameOf = (note: (typeof notes)[number]) => noteName(note.title, note.preview).text;
    const outcome: UncoveredResult = { finished: 0, arrived: [], left: left.map(nameOf) };
    const toLock = [...mine, ...arrived];
    if (toLock.length === 0) return outcome;
    const release = vault.hold();
    try {
      const run = await runNotes(client, engine, toLock.map((note) => note.noteId), "lock");
      const pending = new Set(run.pending.map((p) => p.noteId));
      outcome.finished = mine.filter((note) => !pending.has(note.noteId)).length;
      outcome.arrived = arrived.filter((note) => !pending.has(note.noteId)).map(nameOf);
      return outcome;
    } finally {
      release();
    }
  }, true);
  return result ?? NOTHING_UNCOVERED;
}
