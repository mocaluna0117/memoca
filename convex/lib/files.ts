import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

/**
 * What a deleted file's row becomes: a tombstone, kept so every device learns
 * the file is gone and lets go of its own copy. Nothing about the file is
 * kept with it, its name included; `bytes` stays, for the record.
 */
export function fileTombstone(now: number, seq: number) {
  return {
    storageId: null,
    unreferencedAt: null,
    deletedAt: now,
    name: null,
    mime: null,
    width: null,
    height: null,
    metaSealed: undefined,
    wrappedKey: undefined,
    contentIv: undefined,
    seq,
  };
}

/**
 * How long an account's word that it is about to upload a file holds: past
 * a file's reservation (an hour, let go of by the hourly reaper), and a
 * device's while away, so a commit or a discardUploads sent once it is back
 * still finds its file.
 */
export const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** A SHA-256 as hex, from hex or from base64 (as storage gives it). Null for neither. */
export function shaHex(sha: string): string | null {
  if (/^[0-9a-fA-F]{64}$/.test(sha)) return sha.toLowerCase();
  try {
    const bytes = atob(sha);
    if (bytes.length !== 32) return null;
    return Array.from(bytes, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

/**
 * Records that an account is about to upload a file with this SHA-256, as
 * it is given an address to upload to: what binds the upload to it (see
 * uploadedSize). How many is held by the uploads rate limit, spent by every
 * caller. Without a hash (a client from before this, its page not loaded
 * again yet) it throws, and nothing is written: the client keeps the file
 * and tries again after a wait, rather than send one no write would take.
 */
export async function claimUpload(
  ctx: MutationCtx,
  userId: Id<"users">,
  sha256: string | undefined,
): Promise<void> {
  const sha = sha256 === undefined ? null : shaHex(sha256);
  if (sha === null) {
    throw new ConvexError({
      code: "UPDATE_REQUIRED",
      message: "アプリが新しくなりました。ページを読み込み直してください。",
    });
  }
  await ctx.db.insert("uploadClaims", {
    userId,
    sha256: sha,
    expiresAt: Date.now() + CLAIM_TTL_MS,
  });
}

/** How many words of uploads past their time one run deletes. */
export const CLAIMS_REAPED = 1000;

/** Deletes words of uploads past their time; how many. Run with the hourly reaper. */
export async function reapClaims(ctx: MutationCtx): Promise<number> {
  const stale = await ctx.db
    .query("uploadClaims")
    .withIndex("by_expires", (q) => q.lt("expiresAt", Date.now()))
    .take(CLAIMS_REAPED);
  for (const claim of stale) await ctx.db.delete(claim._id);
  return stale.length;
}

/**
 * The size of a file a client says it has just uploaded, read from storage
 * rather than taken from the client; null when there is no such file, the
 * caller did not say it was about to upload one with its hash (another
 * account's upload, its id somehow known), or a note or file row already
 * points at it. Counted against the quota, a size the client declared could
 * be anything, and a file two rows pointed at would be deleted under one of
 * them when the other let go of it.
 */
export async function uploadedSize(
  ctx: MutationCtx,
  userId: Id<"users">,
  storageId: Id<"_storage">,
): Promise<number | null> {
  const file = await ctx.db.system.get(storageId);
  if (!file) return null;
  const sha = shaHex(file.sha256);
  if (sha === null) return null;
  const claim = await ctx.db
    .query("uploadClaims")
    .withIndex("by_user_sha", (q) => q.eq("userId", userId).eq("sha256", sha))
    // The newest: an older one past its time, not reaped yet, would hide it.
    .order("desc")
    .first();
  if (!claim || claim.expiresAt <= Date.now()) return null;
  const attachment = await ctx.db
    .query("attachments")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (attachment) return null;
  const snapshot = await ctx.db
    .query("noteSnapshots")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (snapshot) return null;
  const version = await ctx.db
    .query("noteVersions")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (version) return null;
  return file.size;
}

/** What a write that can be refused says: why, when it is. */
export type WriteOutcome = { status: "ok" | "rejected"; reason?: string };

/** The most uploads one refused write lets go of: as many as one may carry. */
const MAX_DROPPED = 300;

/**
 * Lets go of the uploads a write was given that did not take them: those
 * nothing holds (uploadedSize), the rest left alone. A refused unlock's are
 * the note's body and files decrypted, which must not stay in storage while
 * the note stays locked; any other's are of no use to anyone.
 */
export async function dropUploads(
  ctx: MutationCtx,
  userId: Id<"users">,
  storageIds: readonly (Id<"_storage"> | undefined | null)[],
): Promise<void> {
  const ids = new Set<Id<"_storage">>();
  for (const id of storageIds) if (id) ids.add(id);
  for (const id of [...ids].slice(0, MAX_DROPPED)) {
    if ((await uploadedSize(ctx, userId, id)) !== null) await ctx.storage.delete(id);
  }
}
