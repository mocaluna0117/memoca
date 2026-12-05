import type { Doc } from "../_generated/dataModel";

/**
 * Room past its quota an account's own rewrites may still take: a lock seals
 * a note and its files, which makes each a few bytes larger, and that must
 * not fail for someone whose notes come to just under their quota.
 */
export function overdraftBytes(user: Doc<"users">): number {
  return Math.max(8 * 1024 * 1024, Math.floor(user.quotaBytes * 0.02));
}

/**
 * Whether growing an account's stored bytes by `delta` takes it past its
 * quota and the overdraft.
 *
 * For the writes that put a file the client uploaded in place of what the
 * note had (a compacted snapshot, a lock or unlock, a sealed copy of a
 * file): the file's size is measured, but nothing else held it to the
 * quota, so one call could store any amount (an upload URL takes a file of
 * any size). Those writes keep a note's size as it was, give or take the
 * sealing, so an honest client is never refused by this; shrinking always
 * passes.
 */
export function exceedsQuota(user: Doc<"users">, delta: number): boolean {
  // Written so that anything not a number refuses rather than lets through.
  if (!Number.isFinite(delta)) return true;
  return (
    delta > 0 &&
    !(user.usedBytes + user.reservedBytes + delta <= user.quotaBytes + overdraftBytes(user))
  );
}

/**
 * The most a version of a note may weigh: what the note itself is counted
 * as, twice over, and a little more. Versions are not counted against the
 * quota; a version is the note as the server has it (or, before a restore,
 * as the device has it), so an honest one is about the note's size, and one
 * refused is only a version not kept.
 */
export function maxVersionBytes(note: Doc<"notes">): number {
  return note.bodyBytes * 2 + 256 * 1024;
}
