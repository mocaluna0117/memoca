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
import { type FolderUnlock, lockNote, unlockNote, uploadsUnderWay } from "./actions";
import { noteName } from "@/lib/note-name";
import { dropIntents, intendLocks, intendedFolder, lockIntents } from "./lock-intents";
import { settleHeldUnlock } from "./unlock-proof";
import {
  coveringFolderOf,
  lockCoverage,
  needsLock,
  planFolderLock,
  planFolderUnlock,
} from "./model";
import { queueLockMoves, settleLockMoves } from "./record-writes";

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
   * A folder's unlock only: notes it would have taken off whose sealed
   * record says nothing of what keeps them locked (locked before records
   * were kept). Left locked, for the person to see named and decide
   * ({@link unlockUnrecorded}).
   */
  unrecorded?: string[];
  /**
   * An unlock taken up again: as {@link unrecorded}, for each folder whose
   * unlock it finished.
   */
  asks?: { folderId: string; noteIds: string[] }[];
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
type UnlockJob = {
  folderId: string;
  noteIds: string[];
  lockTs?: Stamp;
  /** Of them, those with no record the person has said may come unlocked. */
  unrecorded?: string[];
};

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
  /**
   * Locking for a folder's lock: which (the person's choice, written in the
   * note's sealed record; vault/actions lockOnce). Unlocking for one: which.
   */
  forFolder?: { lock?: string | null; unlock?: FolderUnlock },
): Promise<string | null> {
  let reason = "unknown";
  // Before anything can stop it: what is left is finished by the repair pass,
  // for the lock it was set out for (none said: the one written down then).
  let lockFor: string | null = null;
  if (direction === "lock") {
    await intendLocks([noteId], forFolder?.lock ?? null);
    lockFor = forFolder?.lock ?? (await intendedFolder(noteId));
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!vault.isUnlocked) throw new CascadeAbort("vaultClosed");
    if (typeof navigator !== "undefined" && !navigator.onLine) throw new CascadeAbort("offline");
    let outcome;
    try {
      outcome =
        direction === "lock"
          ? await lockNote(client, noteId, { origin, folder: lockFor })
          : await unlockNote(client, noteId, forFolder?.unlock);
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
    if (reason === "notLocked" && direction === "unlock") {
      // Off already by the server's word, the unlock held here (vault/unlock-proof):
      // done once it is taken, not while the note is still locked here.
      const held = await settleHeldUnlock(noteId, engine ? (rows) => engine.takeUnlocks(rows) : null);
      return held === "held" ? "heldUnlock" : null;
    }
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
  /** Unlocking for a folder's unlock: which, for each note. */
  forFolder?: (noteId: string) => FolderUnlock,
  /** Locking for a folder's lock: which (none said: each as written down, vault/lock-intents). */
  lockFor: string | null = null,
): Promise<Pick<CascadeResult, "done" | "pending" | "aborted" | "copiesLeft">> {
  const pending: CascadeResult["pending"] = [];
  const report: LockReport = { copiesLeft: 0 };
  let done = 0;
  // All of them before the first: those not reached when it stops are finished by the repair pass.
  if (direction === "lock") await intendLocks(noteIds, lockFor);
  for (const [index, noteId] of noteIds.entries()) {
    try {
      const reason = await changeNote(client, engine, noteId, direction, "folder", report, {
        lock: lockFor,
        unlock: forFolder?.(noteId),
      });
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
      const run = await runNotes(client, engine, noteIds, "lock", onProgress, undefined, folderId);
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
      // The person's moves written in the records first, those that can be.
      await settleLockMoves().catch(() => 0);
      // Planned while the flag is still on: that is what tells a note the
      // folder locked apart from one locked by hand.
      const plan = planFolderUnlock(folderId, await database.folders.toArray(), await database.notes.toArray());

      const ts = stamp(await deviceId());
      const flag = await client.mutation(api.vault.setFolderLock, { folderId, locked: false, ts });
      if (flag.status !== "ok") return { total: 0, done: 0, pending: [], failed: flag.reason };
      await database.folders.update(folderId, { locked: false, ts: { ...folder.ts, lock: ts } });
      await saveJob(folderId, plan.unlock, ts);

      onProgress?.(0, plan.unlock.length);
      const run = await runNotes(client, engine, plan.unlock, "unlock", onProgress, () => ({
        folder: folderId,
      }));
      const { left, unrecorded, notThisLock } = sortOut(run.pending);
      await saveJob(folderId, left.map((p) => p.noteId), ts);
      await handOver(folderId, plan.keep);
      return {
        ...run,
        total: plan.unlock.length - unrecorded.length - notThisLock,
        kept: plan.keep.length + notThisLock,
        pending: left,
        unrecorded,
      };
    } finally {
      release();
    }
  });
  return result ?? { total: 0, done: 0, pending: [], failed: "busy" };
}

/**
 * What a folder's unlock left locked: on purpose, by the notes' records
 * (another lock's, or locked by hand), and for the person to decide (no
 * record); the rest, still to do.
 */
function sortOut(pending: CascadeResult["pending"]) {
  const unrecorded = pending.filter((p) => p.reason === "unrecorded").map((p) => p.noteId);
  const notThisLock = pending.filter((p) => p.reason === "notThisLock").length;
  const left = pending.filter((p) => p.reason !== "unrecorded" && p.reason !== "notThisLock");
  return { left, unrecorded, notThisLock };
}

/**
 * Notes a folder's unlock left locked because another folder's lock still
 * covers them: those whose record says this folder's lock kept them locked
 * now say the other's, which is what keeps them so (one the record says
 * nothing of, or "note", is left as it is). Written when each can be read
 * (vault/record-writes).
 */
async function handOver(folderId: string, kept: string[]) {
  const database = db();
  const coverage = lockCoverage(await database.folders.toArray());
  const notes = await database.notes.bulkGet(kept);
  await queueLockMoves(
    notes.flatMap((note) => {
      const cover = note ? coveringFolderOf(note, coverage) : null;
      return note && cover && cover !== folderId
        ? [{ noteId: note.noteId, from: folderId, to: cover, epoch: note.keyEpoch }]
        : [];
    }),
  );
}

/**
 * Takes off, for a folder's unlock, the notes it left locked as having no
 * record ({@link CascadeResult.unrecorded}), now that the person has seen
 * them named and said so. Only those still inside the folder, its lock off,
 * and no other lock covering them: as when the folder's unlock was planned.
 */
export async function unlockUnrecorded(
  client: ConvexReactClient,
  engine: SyncEngine | null,
  folderId: string,
  noteIds: string[],
  onProgress?: Progress,
): Promise<CascadeResult> {
  const result = await exclusive(async (): Promise<CascadeResult> => {
    const release = vault.hold();
    try {
      if (!navigator.onLine) return { total: 0, done: 0, pending: [], aborted: "offline" };
      const database = db();
      const folders = await database.folders.toArray();
      const folder = folders.find((f) => f.folderId === folderId);
      if (!folder || lockCoverage(folders).has(folderId)) {
        return { total: 0, done: 0, pending: [], failed: "relocked" };
      }
      // As the folder's unlock plans it, the folder still locked.
      const plan = planFolderUnlock(
        folderId,
        folders.map((f) => (f.folderId === folderId ? { ...f, locked: true } : f)),
        await database.notes.toArray(),
      );
      const chosen = noteIds.filter((id) => plan.unlock.includes(id));
      // Written down before any is tried, as the folder's unlock does: what
      // is not reached is finished by the repair pass, these as allowed.
      const job = (await readJobs()).find((j) => j.folderId === folderId);
      const lockTs = job?.lockTs ?? folder.ts.lock;
      const earlier = (job?.noteIds ?? []).filter((id) => !chosen.includes(id));
      const allowed = [...new Set([...(job?.unrecorded ?? []), ...chosen])];
      await saveJob(folderId, [...earlier, ...chosen], lockTs, allowed);
      onProgress?.(0, chosen.length);
      const run = await runNotes(client, engine, chosen, "unlock", onProgress, () => ({
        folder: folderId,
        unrecorded: true,
      }));
      const { left, notThisLock } = sortOut(run.pending);
      await saveJob(folderId, [...earlier, ...left.map((p) => p.noteId)], lockTs, allowed);
      return {
        ...run,
        total: chosen.length - notThisLock,
        kept: notThisLock,
        pending: left,
      };
    } finally {
      release();
    }
  });
  return result ?? { total: 0, done: 0, pending: [], failed: "busy" };
}

/** What is left of a folder's unlock, beside the other folders'; none, the folder's taken out. */
async function saveJob(
  folderId: string,
  remaining: string[],
  lockTs?: Stamp,
  unrecorded?: string[],
) {
  const others = (await readJobs()).filter((job) => job.folderId !== folderId);
  const allowed = unrecorded?.filter((id) => remaining.includes(id)) ?? [];
  await writeJobs(
    remaining.length > 0
      ? [
          ...others,
          { folderId, noteIds: remaining, lockTs, ...(allowed.length > 0 ? { unrecorded: allowed } : {}) },
        ]
      : others,
  );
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
      // The person's moves written in the records first, those that can be.
      await settleLockMoves().catch(() => 0);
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
        const run = await runNotes(client, engine, still, "unlock", undefined, (id) => ({
          folder: job.folderId,
          unrecorded: job.unrecorded?.includes(id) === true,
        }));
        const { left, unrecorded, notThisLock } = sortOut(run.pending);
        await saveJob(job.folderId, left.map((p) => p.noteId), job.lockTs, job.unrecorded);
        total.total += still.length - unrecorded.length - notThisLock;
        total.done += run.done;
        total.pending.push(...left);
        if (unrecorded.length > 0) {
          total.asks = [...(total.asks ?? []), { folderId: job.folderId, noteIds: unrecorded }];
        }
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

/** What {@link lockUncovered} did, and left. */
export type UncoveredResult = {
  /** Notes this device had set out to lock, locked now. */
  finished: number;
  /** Plaintext notes inside a locked folder left for the person: their names. */
  left: string[];
};

export const NOTHING_UNCOVERED: UncoveredResult = { finished: 0, left: [] };

/**
 * Finishes the locks this device set out to make and did not (a folder's
 * lock cut short, a move into a locked folder before the lock went on):
 * the notes it wrote down, still at the epoch they had then (vault/lock-intents).
 * Skipped while another cascade runs.
 *
 * Any other plaintext note inside a locked folder is left as it is, read
 * only, and named for the person to look at: one written on a device that
 * did not know of the lock, being locked by another device, or one the
 * server made, or said was unlocked elsewhere, with what it sent. Locked
 * here without the person, a new key would seal the server's text as theirs.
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
    const intents = await lockIntents();
    // Entries for notes locked since, gone, moved on, or under no lock (a
    // move into a locked folder that stopped before the move): let go.
    const stale = Object.keys(intents).filter((id) => {
      const note = notes.find((n) => n.noteId === id);
      return !note || note.keyEpoch !== intents[id] || !needsLock(note, coverage);
    });
    if (stale.length > 0) await dropIntents(stale);

    const uncovered = notes.filter((note) => needsLock(note, coverage));
    const mine = uncovered.filter((note) => intents[note.noteId] === note.keyEpoch);
    const left = uncovered
      .filter((note) => !mine.includes(note))
      .map((note) => noteName(note.title, note.preview).text);
    if (mine.length === 0) return { finished: 0, left };
    const release = vault.hold();
    try {
      const run = await runNotes(client, engine, mine.map((note) => note.noteId), "lock");
      return { finished: run.done, left };
    } finally {
      release();
    }
  }, true);
  return result ?? NOTHING_UNCOVERED;
}
