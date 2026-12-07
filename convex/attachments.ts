import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { type MutationCtx, internalMutation, mutation, query } from "./_generated/server";
import { nearLimit } from "./lib/budget";
import {
  ALLOWED_MIME,
  MAX_REFS_PER_NOTE,
  MAX_REPLACED_PER_CALL,
  RESERVATION_TTL_MS,
  SWEEP_BATCH,
  UNREFERENCED_GRACE_MS,
  UPDATE_APP,
} from "./lib/constants";
import { sealedV } from "./lib/ops";
import { allNotesReported, isInUse, settleUse, unusedSince } from "./lib/refs";
import { openSeq } from "./lib/seq";
import { CLAIMS_REAPED, CLAIM_TTL_MS, claimUpload, fileTombstone, reapClaims } from "./lib/files";
import { withinLimits } from "./lib/limits";
import { PER_OP_BYTES, spend } from "./lib/rateLimits";
import { getConfig, requireUser } from "./lib/user";

/**
 * Reserves quota and hands back an upload URL.
 *
 * Quota is held before the bytes exist and released either when the upload is
 * committed (replaced by the real, server-measured size) or when the hourly
 * reaper finds the reservation abandoned. Without the reservation step two
 * parallel uploads could each pass a quota check and together blow past it.
 */
export const reserve = mutation({
  args: {
    attachmentId: v.string(),
    noteId: v.string(),
    bytes: v.number(),
    /** Null for a locked attachment: the real type is inside `metaSealed`. */
    mime: v.union(v.string(), v.null()),
    name: v.union(v.string(), v.null()),
    width: v.union(v.number(), v.null()),
    height: v.union(v.number(), v.null()),
    locked: v.boolean(),
    wrappedKey: v.optional(sealedV),
    contentIv: v.optional(v.bytes()),
    metaSealed: v.optional(sealedV),
    /** Declared type used for the size check when the real one is encrypted. */
    category: v.union(v.literal("image"), v.literal("video"), v.literal("other")),
    /**
     * The SHA-256 (hex) of the very bytes about to be uploaded: what makes
     * the upload this account's (lib/files claimUpload). Older clients send
     * none and are told to load the page again, their file kept.
     */
    sha256: v.optional(v.string()),
    /** As sync.pull's: older clients leave it out (convex/sync heldForOlder). */
    mergeAware: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!withinLimits(args)) {
      return { status: "rejected" as const, reason: "tooLong", uploadUrl: null };
    }
    const config = await getConfig(ctx);
    const now = Date.now();

    const existing = await ctx.db
      .query("attachments")
      .withIndex("by_user_attachment", (q) =>
        q.eq("userId", user._id).eq("attachmentId", args.attachmentId),
      )
      .unique();
    if (existing?.status === "committed") {
      return { status: "already" as const, uploadUrl: null };
    }

    if (args.mime !== null && !ALLOWED_MIME.includes(args.mime as (typeof ALLOWED_MIME)[number])) {
      return { status: "rejected" as const, reason: "unsupportedType", uploadUrl: null };
    }
    const cap =
      args.category === "video"
        ? config.maxVideoBytes
        : args.category === "image"
          ? config.maxImageBytes
          : config.maxVideoBytes;
    if (!Number.isInteger(args.bytes) || args.bytes <= 0 || args.bytes > cap) {
      return { status: "rejected" as const, reason: "tooLarge", uploadUrl: null, cap };
    }
    if (!(user.usedBytes + user.reservedBytes + args.bytes <= user.quotaBytes)) {
      return { status: "rejected" as const, reason: "quotaExceeded", uploadUrl: null };
    }

    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .unique();
    if (note?.purged && note.purgedFor === "merge" && !args.mergeAware) {
      // An older client, held before it learns of this (sync heldForOlder):
      // told the note is unknown, it asks again every few seconds while the
      // note is still there for it. Thrown on, it keeps the file and waits
      // longer each time.
      throw new ConvexError(UPDATE_APP);
    }
    if (!note || note.purged) {
      return { status: "rejected" as const, reason: "unknownNote", uploadUrl: null };
    }
    // A plaintext file for a locked note would sit readable on the server
    // for as long as it is stored. The client encrypts and asks again.
    if (note.locked && !args.locked) {
      return { status: "rejected" as const, reason: "lockMismatch", uploadUrl: null };
    }

    const seq = await openSeq(ctx, user._id);
    const expiresAt = now + RESERVATION_TTL_MS;

    if (existing) {
      // A retried upload: refresh the window, keep the same reservation. One
      // the reaper let go of holds nothing any more, so none is given back.
      const held = existing.status === "reserved" ? existing.reservedBytes : 0;
      await ctx.db.patch(existing._id, {
        status: "reserved",
        reservedBytes: args.bytes,
        expiresAt,
        // As the file is now: one asked for in plaintext and then, its note
        // locked meanwhile, encrypted (lockMismatch) is the encrypted one.
        // Kept as it was, the row said plaintext of what was ciphertext.
        mime: args.mime,
        name: args.name,
        metaSealed: args.metaSealed,
        locked: args.locked,
        wrappedKey: args.wrappedKey,
        contentIv: args.contentIv,
        width: args.width,
        height: args.height,
        category: args.category,
        seq: seq.next(),
      });
      await ctx.db.patch(user._id, {
        reservedBytes: Math.max(0, user.reservedBytes - held + args.bytes),
      });
    } else {
      await ctx.db.insert("attachments", {
        userId: user._id,
        attachmentId: args.attachmentId,
        noteId: args.noteId,
        status: "reserved",
        storageId: null,
        reservedBytes: args.bytes,
        bytes: 0,
        mime: args.mime,
        name: args.name,
        metaSealed: args.metaSealed,
        locked: args.locked,
        wrappedKey: args.wrappedKey,
        contentIv: args.contentIv,
        width: args.width,
        height: args.height,
        unreferencedAt: null,
        deletedAt: null,
        expiresAt,
        category: args.category,
        seq: seq.next(),
        createdAt: now,
      });
      await ctx.db.patch(user._id, { reservedBytes: user.reservedBytes + args.bytes });
    }
    await seq.commit();
    // Only for an upload URL given: refused, the reservation above is not
    // kept either, and the file waits on the device for the next round.
    await spend(ctx, "uploads", user._id);
    await claimUpload(ctx, user._id, args.sha256);

    return {
      status: "ok" as const,
      uploadUrl: await ctx.storage.generateUploadUrl(),
      expiresAt,
    };
  },
});

/** Resolves attachment ids to time-limited download URLs. */
export const urls = query({
  args: { attachmentIds: v.array(v.string()) },
  handler: async (ctx, { attachmentIds }) => {
    const user = await requireUser(ctx);
    const out: Record<string, string | null> = {};
    for (const id of attachmentIds.slice(0, 64)) {
      const row = await ctx.db
        .query("attachments")
        .withIndex("by_user_attachment", (q) =>
          q.eq("userId", user._id).eq("attachmentId", id),
        )
        .unique();
      out[id] =
        row && row.status === "committed" && row.storageId && row.deletedAt === null
          ? await ctx.storage.getUrl(row.storageId)
          : null;
    }
    return out;
  },
});

/**
 * Which notes use each of these files, as their devices last reported it:
 * for replacing a file in every note that shows it.
 */
export const usedBy = query({
  args: { attachmentIds: v.array(v.string()) },
  handler: async (ctx, { attachmentIds }) => {
    const user = await requireUser(ctx);
    const out: Record<string, string[]> = {};
    for (const id of attachmentIds.slice(0, MAX_REPLACED_PER_CALL)) {
      const rows = await ctx.db
        .query("attachmentRefs")
        .withIndex("by_user_attachment", (q) => q.eq("userId", user._id).eq("attachmentId", id))
        .take(MAX_REFS_PER_NOTE);
      out[id] = [...new Set(rows.map((row) => row.noteId))];
    }
    return out;
  },
});

/**
 * Records that smaller copies have taken the place of these files in the
 * notes that showed them (a PNG written again as WebP). Once unused, such a
 * file is deleted by the daily sweep a week later rather than thirty days
 * (see unusedSince), with every check the sweep makes; one that is unused
 * already counts from now. Only the caller's own uploaded files are marked,
 * and only where the copy named with it is stored: a copy that never
 * reached the server has taken nobody's place.
 */
export const markReplaced = mutation({
  args: { replaced: v.array(v.object({ original: v.string(), copy: v.string() })) },
  handler: async (ctx, { replaced }) => {
    const user = await requireUser(ctx);
    if (replaced.length > MAX_REPLACED_PER_CALL) {
      return { status: "rejected" as const, reason: "tooMany" };
    }
    if (!withinLimits(replaced)) return { status: "rejected" as const, reason: "tooLong" };
    await spend(ctx, "noteBytes", user._id, PER_OP_BYTES * (1 + replaced.length));
    const own = (attachmentId: string) =>
      ctx.db
        .query("attachments")
        .withIndex("by_user_attachment", (q) => q.eq("userId", user._id).eq("attachmentId", attachmentId))
        .unique();
    const now = Date.now();
    let marked = 0;
    const seen = new Set<string>();
    for (const { original, copy } of replaced) {
      if (seen.has(original) || original === copy) continue;
      seen.add(original);
      const stored = await own(copy);
      if (!stored || stored.status !== "committed" || stored.deletedAt !== null) continue;
      const row = await own(original);
      if (!row || row.status !== "committed" || row.deletedAt !== null) continue;
      const mark = { replacedAt: row.replacedAt ?? now };
      await ctx.db.patch("attachments", row._id, {
        ...mark,
        ...(row.unreferencedAt === null
          ? {}
          : { unreferencedAt: Math.min(row.unreferencedAt, unusedSince(mark, now)) }),
      });
      marked += 1;
    }
    return { status: "ok" as const, marked };
  },
});

/** Reservations released per run; it runs again at once while there are more. */
const REAP_BATCH = 200;

/**
 * Rows of every account's, read in order until `most` or until the
 * transaction has read nearly what it may. Taken a count at a time, a
 * hundred rows made large by one account read past what one transaction may:
 * the run failed whole, every time, and nobody's were ever reached.
 * `more` says the reading stopped short, for the caller to run again.
 */
async function readSome<T>(
  ctx: MutationCtx,
  rows: AsyncIterable<T>,
  most: number,
): Promise<{ rows: T[]; more: boolean }> {
  const taken: T[] = [];
  for await (const row of rows) {
    taken.push(row);
    if (taken.length >= most || (await nearLimit(ctx))) return { rows: taken, more: true };
  }
  return { rows: taken, more: false };
}

/** Releases quota held by uploads that never completed, and lets go of words of uploads past their time. Runs hourly. */
export const reapReservations = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const { rows: stale, more } = await readSome(
      ctx,
      ctx.db
        .query("attachments")
        .withIndex("by_status_expires", (q) => q.eq("status", "reserved").lt("expiresAt", now)),
      REAP_BATCH,
    );

    const releasedPerUser = new Map<Id<"users">, number>();
    for (const row of stale) {
      await ctx.db.patch(row._id, { status: "orphan", expiresAt: null });
      releasedPerUser.set(
        row.userId,
        (releasedPerUser.get(row.userId) ?? 0) + row.reservedBytes,
      );
    }
    for (const [userId, bytes] of releasedPerUser) {
      const user = await ctx.db.get(userId);
      if (user) {
        await ctx.db.patch(userId, {
          reservedBytes: Math.max(0, user.reservedBytes - bytes),
        });
      }
    }
    // Words of uploads past their time, a run more if there are more. Every
    // run releases what it read, so each goes further than the last.
    const reaped = await reapClaims(ctx);
    if (more || reaped === CLAIMS_REAPED) {
      await ctx.scheduler.runAfter(0, internal.attachments.reapReservations, {});
    }
    return { released: stale.length, claimsReaped: reaped };
  },
});

/**
 * A device reports which files a note uses, read from its copy of the note.
 *
 * Accepted only when that copy is the server's latest (`throughSeq` equals the
 * note's `lastUpdateSeq`): a device that has not caught up could otherwise
 * report a file as gone that another device just added. Files that end up
 * named by no note are marked unused from now; files named again are unmarked.
 * The note's own files are checked too, which covers files it stopped using
 * before reports existed.
 */
export const reportRefs = mutation({
  args: {
    noteId: v.string(),
    throughSeq: v.number(),
    refs: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (args.refs.length > MAX_REFS_PER_NOTE || args.refs.some((id) => id.length > 64)) {
      return { status: "rejected" as const, reason: "tooMany" };
    }
    if (!withinLimits(args)) return { status: "rejected" as const, reason: "tooLong" };
    // Counted as the edits it writes are: a row a file, called as often as liked.
    await spend(ctx, "noteBytes", user._id, PER_OP_BYTES * (1 + args.refs.length));
    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .unique();
    if (!note || note.purged) return { status: "rejected" as const, reason: "unknownNote" };
    if (args.throughSeq !== note.lastUpdateSeq) return { status: "stale" as const };

    const now = Date.now();
    const wanted = new Set(args.refs);
    const existing = await ctx.db
      .query("attachmentRefs")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .take(MAX_REFS_PER_NOTE + 1);
    const had = new Set(existing.map((row) => row.attachmentId));
    const changed: string[] = [];
    for (const row of existing) {
      if (wanted.has(row.attachmentId)) continue;
      await ctx.db.delete("attachmentRefs", row._id);
      changed.push(row.attachmentId);
    }
    for (const attachmentId of wanted) {
      if (had.has(attachmentId)) continue;
      await ctx.db.insert("attachmentRefs", { userId: user._id, noteId: args.noteId, attachmentId });
      changed.push(attachmentId);
    }
    const own = await ctx.db
      .query("attachments")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .take(MAX_REFS_PER_NOTE);
    await settleUse(ctx, user._id, [...changed, ...own.map((row) => row.attachmentId)], now);

    // Other devices learn the note is reported, so they do not report it again.
    const seq = await openSeq(ctx, user._id);
    await ctx.db.patch("notes", note._id, { refsThroughSeq: args.throughSeq, seq: seq.next() });
    await seq.commit();
    return { status: "ok" as const };
  },
});

/**
 * Deletes files that no note has used for 30 days, and uploads that never
 * completed. Runs daily; `now` exists for tests.
 *
 * A file is deleted only while every note of its owner has reported the files
 * it uses as of its latest change, so a use nobody has reported yet cannot be
 * missed. The row stays as a tombstone so devices drop their copies.
 */
export const sweepUnreferenced = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const orphans = await deleteOrphans(ctx);
    const { deleted, waiting } = await sweepUnreferencedFrom(ctx, now, null, 0, []);
    return { orphans, deleted, waiting };
  },
});

/** The daily sweep's next page of files unused past the grace (see {@link sweepUnreferencedFrom}). */
export const sweepUnreferencedPage = internalMutation({
  args: {
    now: v.number(),
    cursor: v.union(v.string(), v.null()),
    round: v.number(),
    /** Owners found not ready this day: not asked again. */
    notReady: v.optional(v.array(v.id("users"))),
  },
  handler: async (ctx, { now, cursor, round, notReady }) =>
    await sweepUnreferencedFrom(ctx, now, cursor, round, notReady ?? []),
});

/** Files unused past the grace read per page, and how many bytes at most. */
const UNREFERENCED_PAGE = 200;
const UNREFERENCED_PAGE_BYTES = 4 * 1024 * 1024;
/** How many runs one day's sweep may take, at most: some 10k files, a bound on what one account can make it read. */
const MAX_SWEEP_ROUNDS = 50;
/** Owners not ready carried from run to run, at most. */
const MAX_NOT_READY = 200;

/**
 * Deletes a page of files unused past the grace, from `cursor`, then goes on
 * from where it stopped in a run of its own, to the end of them. Files whose
 * owner has not reported every note are passed over, not waited at: however
 * many one account has, everyone else's are still reached the same day.
 * A run that stops partway (enough deleted, or the reads near the limit)
 * reads its page again; one that got nowhere ends the day's sweep.
 */
async function sweepUnreferencedFrom(
  ctx: MutationCtx,
  now: number,
  cursor: string | null,
  round: number,
  notReady: Id<"users">[],
): Promise<{ deleted: number; waiting: number }> {
  const cutoff = now - UNREFERENCED_GRACE_MS;
  const page = await ctx.db
    .query("attachments")
    .withIndex("by_unreferenced", (q) => q.gt("unreferencedAt", 0).lt("unreferencedAt", cutoff))
    .paginate({ numItems: UNREFERENCED_PAGE, cursor, maximumBytesRead: UNREFERENCED_PAGE_BYTES });
  // Each owner's notes are read once a day, not once a run.
  const ready = new Map<Id<"users">, boolean>(notReady.map((id) => [id, false]));
  const freed = new Map<Id<"users">, number>();
  const writers = new Map<Id<"users">, Awaited<ReturnType<typeof openSeq>>>();
  let deleted = 0;
  let waiting = 0;
  let settled = 0;
  let stopped = false;
  for (const row of page.page) {
    if (deleted >= SWEEP_BATCH || (await nearLimit(ctx))) {
      stopped = true;
      break;
    }
    if (row.status !== "committed" || row.deletedAt !== null) continue;
    if (await isInUse(ctx, row.userId, row.attachmentId)) {
      await ctx.db.patch("attachments", row._id, { unreferencedAt: null });
      settled += 1;
      continue;
    }
    if (!ready.has(row.userId)) ready.set(row.userId, await allNotesReported(ctx, row.userId));
    if (!ready.get(row.userId)) {
      waiting += 1;
      continue;
    }
    let seq = writers.get(row.userId);
    if (!seq) {
      seq = await openSeq(ctx, row.userId);
      writers.set(row.userId, seq);
    }
    if (row.storageId) await ctx.storage.delete(row.storageId);
    await ctx.db.patch("attachments", row._id, fileTombstone(now, seq.next()));
    freed.set(row.userId, (freed.get(row.userId) ?? 0) + row.bytes);
    deleted += 1;
  }
  for (const [userId, bytes] of freed) {
    const user = await ctx.db.get("users", userId);
    if (user) await ctx.db.patch("users", userId, { usedBytes: Math.max(0, user.usedBytes - bytes) });
  }
  for (const seq of writers.values()) await seq.commit();

  // Stopped partway: the same page again, now without what this run took
  // out of it; a page read to its end: the next one.
  let next: string | null | undefined;
  if (stopped) next = deleted + settled > 0 ? cursor : undefined;
  else next = page.isDone ? undefined : page.continueCursor;
  if (stopped && deleted + settled === 0) {
    console.error("sweepUnreferenced: a run deleted nothing before its limit; stopped for today");
  } else if (next !== undefined && round + 1 >= MAX_SWEEP_ROUNDS) {
    console.error("sweepUnreferenced: stopped after the most runs a day");
  } else if (next !== undefined) {
    await ctx.scheduler.runAfter(0, internal.attachments.sweepUnreferencedPage, {
      now,
      cursor: next,
      round: round + 1,
      notReady: [...ready].flatMap(([id, ok]) => (ok ? [] : [id])).slice(0, MAX_NOT_READY),
    });
  }
  return { deleted, waiting };
}

/**
 * Deletes the rows, and any file, of uploads that never completed (released
 * by the reaper): a batch, and another run at once while there are more.
 * How many it deleted.
 */
async function deleteOrphans(ctx: MutationCtx): Promise<number> {
  const { rows, more } = await readSome(
    ctx,
    ctx.db.query("attachments").withIndex("by_status_expires", (q) => q.eq("status", "orphan")),
    SWEEP_BATCH,
  );
  for (const row of rows) {
    if (row.storageId) await ctx.storage.delete(row.storageId);
    await ctx.db.delete("attachments", row._id);
  }
  if (more) await ctx.scheduler.runAfter(0, internal.attachments.sweepOrphans, {});
  return rows.length;
}

export const sweepOrphans = internalMutation({
  args: {},
  handler: async (ctx) => ({ orphans: await deleteOrphans(ctx) }),
});

/** Files let go of per call to {@link deleteUnusedNow}; the client asks again while there are more. */
const DELETE_NOW_BATCH = 100;
/**
 * How long a file has been unused before it may be deleted at once: not one
 * just cut from a note, which a paste a moment later may use again.
 */
const DELETE_NOW_AFTER_MS = 10 * 60 * 1000;

/**
 * Deletes the caller's unused files now, instead of after the 30 days the
 * daily sweep waits: as the sweep does, only once every note has reported
 * the files it uses, and only files no note uses. What an undo in a note
 * would have brought back is then gone for good, which the client says
 * before asking.
 */
export const deleteUnusedNow = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    // Each call reads up to thousands of the account's rows.
    await spend(ctx, "purges", user._id);
    if (!(await allNotesReported(ctx, user._id))) {
      return { status: "notReported" as const, deleted: 0, freed: 0, more: false };
    }
    const now = Date.now();
    const rows = await ctx.db
      .query("attachments")
      .withIndex("by_user_seq", (q) => q.eq("userId", user._id))
      .take(5000);
    const unused = rows.filter(
      (row) =>
        row.status === "committed" &&
        row.deletedAt === null &&
        row.unreferencedAt !== null &&
        row.unreferencedAt < now - DELETE_NOW_AFTER_MS,
    );
    const seq = await openSeq(ctx, user._id);
    let deleted = 0;
    let freed = 0;
    for (const row of unused.slice(0, DELETE_NOW_BATCH)) {
      if (await isInUse(ctx, user._id, row.attachmentId)) {
        await ctx.db.patch("attachments", row._id, { unreferencedAt: null });
        continue;
      }
      if (row.storageId) await ctx.storage.delete(row.storageId);
      await ctx.db.patch("attachments", row._id, fileTombstone(now, seq.next()));
      freed += row.bytes;
      deleted += 1;
    }
    if (freed > 0) {
      await ctx.db.patch("users", user._id, { usedBytes: Math.max(0, user.usedBytes - freed) });
    }
    await seq.commit();
    return {
      status: "ok" as const,
      deleted,
      freed,
      more: unused.length > DELETE_NOW_BATCH,
    };
  },
});

/**
 * Recomputes each user's storage total from the rows that actually exist, and
 * deletes stored files nothing points at. A slow, boring backstop against the
 * accounting drifting away from reality.
 */
export const reconcileStorage = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    /**
     * Pages still to go after this one, each scheduled after the last: the
     * cron starts it with none given, and it goes on to the end of storage
     * (up to RECONCILE_PAGES pages a run), rather than looking at the first
     * 200 files only, as it did.
     */
    pagesLeft: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const page = await ctx.db.system
      .query("_storage")
      .paginate({ numItems: 200, cursor: args.cursor ?? null });

    let removed = 0;
    for (const file of page.page) {
      if (await heldByRow(ctx, file._id)) continue;
      // Give a just-uploaded file time to have its row written.
      if (Date.now() - file._creationTime < RESERVATION_TTL_MS) continue;
      await ctx.storage.delete(file._id);
      removed += 1;
    }
    const pagesLeft = (args.pagesLeft ?? RECONCILE_PAGES) - 1;
    if (!page.isDone && pagesLeft > 0) {
      await ctx.scheduler.runAfter(0, internal.attachments.reconcileStorage, {
        cursor: page.continueCursor,
        pagesLeft,
      });
    }
    return { removed, isDone: page.isDone, cursor: page.continueCursor };
  },
});

/** Whether a file, a note's snapshot or a note's version points at a stored file. */
async function heldByRow(ctx: MutationCtx, storageId: Id<"_storage">): Promise<boolean> {
  const attachment = await ctx.db
    .query("attachments")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (attachment) return true;
  const snapshot = await ctx.db
    .query("noteSnapshots")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (snapshot) return true;
  const version = await ctx.db
    .query("noteVersions")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  return version !== null;
}

/**
 * Uploads looked over by {@link sweepUnclaimedUploads}: those made in the
 * hours before the day their words of upload hold (CLAIM_TTL_MS), more than
 * an hour's worth, so that a run missed is made up by the next.
 */
const UNCLAIMED_WINDOW_MS = 3 * 60 * 60 * 1000;

/**
 * Deletes uploads no row took, once no write can take them any more: a
 * write takes an upload only while the word of it said before it was made
 * still holds (lib/files uploadedSize), for a day. Left to the weekly
 * reconcile, an upload URL taken and not used kept its file, of whatever
 * size, up to a week. Runs hourly, newest first, a batch at a time.
 */
export const sweepUnclaimedUploads = internalMutation({
  args: { before: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const newest = args.before ?? Date.now() - CLAIM_TTL_MS;
    const oldest = Date.now() - CLAIM_TTL_MS - UNCLAIMED_WINDOW_MS;
    let removed = 0;
    for await (const file of ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) =>
        q.gt("_creationTime", oldest).lt("_creationTime", newest),
      )
      .order("desc")) {
      if (!(await heldByRow(ctx, file._id))) {
        await ctx.storage.delete(file._id);
        removed += 1;
      }
      if (await nearLimit(ctx)) {
        await ctx.scheduler.runAfter(0, internal.attachments.sweepUnclaimedUploads, {
          before: file._creationTime,
        });
        break;
      }
    }
    return { removed };
  },
});

/** Pages of 200 stored files one reconcile run looks over, at most. */
const RECONCILE_PAGES = 500;
