import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { type MutationCtx, internalMutation, mutation } from "./_generated/server";
import { MAX_REFS_PER_NOTE, TOMBSTONE_MS, UNREFERENCED_GRACE_MS } from "./lib/constants";
import { fileTombstone } from "./lib/files";
import { systemOf } from "./lib/folders";
import { type Stamp, isNewer } from "./lib/hlc";
import { stampV } from "./lib/ops";
import { QUERIES_RESERVE, nearLimit } from "./lib/budget";
import { withinLimits } from "./lib/limits";
import { spend } from "./lib/rateLimits";
import { allNotesReported, dropNoteRefs, isInUse, settleUse } from "./lib/refs";
import { type SeqWriter, openSeq } from "./lib/seq";
import { deleteSnapshot } from "./lib/snapshots";
import { requireUser } from "./lib/user";
import { dropVersions } from "./versions";

/** Notes purged per transaction before the rest is rescheduled. */
const PURGE_BATCH = 40;
/** The shortest retention any user can pick; nothing younger can be due. */
const MIN_RETENTION_DAYS = 7;

/**
 * Permanently removes a note: its updates, its snapshot, its files, and the
 * bytes they held against the quota. The metadata row survives as a tombstone
 * so devices that were offline learn the note is gone rather than resurrecting
 * it from their own copy.
 */
async function purgeNote(
  ctx: MutationCtx,
  note: Doc<"notes">,
  seq: SeqWriter,
  othersReported: () => Promise<boolean>,
  purgedFor?: "merge",
): Promise<number> {
  let freed = 0;

  const updates = await ctx.db
    .query("noteUpdates")
    .withIndex("by_note_seq", (q) => q.eq("userId", note.userId).eq("noteId", note.noteId))
    .take(2000);
  for (const row of updates) await ctx.db.delete(row._id);

  const snapshot = await ctx.db
    .query("noteSnapshots")
    .withIndex("by_user_note", (q) =>
      q.eq("userId", note.userId).eq("noteId", note.noteId),
    )
    .unique();
  if (snapshot) await deleteSnapshot(ctx, snapshot);
  freed += note.bodyBytes;
  await dropVersions(ctx, note.userId, note.noteId);

  // This note's own uses go first, so a file it shares with another note is
  // judged by the other note's use alone.
  const used = await dropNoteRefs(ctx, note.userId, note.noteId, MAX_REFS_PER_NOTE);

  const attachments = await ctx.db
    .query("attachments")
    .withIndex("by_user_note", (q) =>
      q.eq("userId", note.userId).eq("noteId", note.noteId),
    )
    .take(500);
  const now = Date.now();
  for (const row of attachments) {
    if (row.deletedAt !== null) continue;
    const live = row.status === "committed";
    // Copied into another note that still shows it: it stays, for that note.
    if (live && (await isInUse(ctx, note.userId, row.attachmentId))) continue;
    if (live && purgedFor === "merge") {
      // A quick note tab put into another: a device that pasted it there
      // and had not sent that yet makes a tab of what it wrote, showing
      // the file (src/lib/quick/rescue). Kept for it, as a file just
      // unused is (one unused already, from when it was): the sweep
      // deletes it if nothing shows it by then.
      await ctx.db.patch(row._id, { unreferencedAt: row.unreferencedAt ?? now });
      continue;
    }
    if (live && !(await othersReported())) {
      // Another note may show it without having said so yet. Deleting it now
      // would take it from that note on every device, so the sweep deletes
      // it, and gives its bytes back, once every note has reported.
      await ctx.db.patch(row._id, { unreferencedAt: now - UNREFERENCED_GRACE_MS });
      continue;
    }
    if (row.storageId) await ctx.storage.delete(row.storageId);
    if (live) freed += row.bytes;
    // Kept as a tombstone, as the sweep keeps what it deletes: a device
    // learns the file is gone and lets go of its copy, rather than keeping
    // the row of a file that no longer exists. A reservation keeps its
    // status, for the reaper to give its room back.
    await ctx.db.patch(row._id, fileTombstone(now, seq.next()));
  }
  // Files of other notes that only this one still used are unused from now.
  await settleUse(ctx, note.userId, used, Date.now());

  await ctx.db.patch(note._id, {
    purged: true,
    purgedAt: Date.now(),
    title: null,
    titleSealed: undefined,
    preview: null,
    wrappedKey: undefined,
    bodyBytes: 0,
    lastUpdateSeq: 0,
    snapshotSeq: 0,
    sinceSnapshot: { count: 0, bytes: 0 },
    ...(purgedFor ? { purgedFor } : {}),
    seq: seq.next(),
  });

  return freed;
}

/** Rows of a folder read at once while its subtree is collected. */
const SUBTREE_PAGE = 500;
/** Rows collected for one transaction's purge: what is past them is left to the next. */
const SUBTREE_MOST = 2000;
/**
 * What collecting leaves unread of what a transaction may read, for the
 * purge that follows: collected up to the limit, a round of large rows had
 * nothing left to purge with, and went on for ever (see purgeTargets).
 */
const COLLECT_RESERVE_BYTES = 8 * 1024 * 1024;
const COLLECT_RESERVE_DOCS = 10_000;
/** Two lookups a folder collected, and as many again to see whether it can go. */
const COLLECT_RESERVE_QUERIES = 2 * QUERIES_RESERVE;
/** Ids one purge takes, of folders and of notes each: a trash of thousands, emptied at once. */
export const MAX_PURGE_IDS = 5000;
/** Rounds one purge goes on for at most, however each of them went. */
const MAX_PURGE_ROUNDS = 1000;

async function collectedEnough(ctx: MutationCtx): Promise<boolean> {
  const { bytesRead, documentsRead, databaseQueries } = await ctx.meta.getTransactionMetrics();
  return (
    bytesRead.remaining < COLLECT_RESERVE_BYTES ||
    documentsRead.remaining < COLLECT_RESERVE_DOCS ||
    databaseQueries.remaining < COLLECT_RESERVE_QUERIES
  );
}

/**
 * Collects a trashed folder and what is under it, depth first, so that a
 * round of a large tree reaches folders with nothing under them, which can
 * go, rather than a breadth of folders none of which can. A folder comes
 * before every folder under it. Only those not purged yet, by an index that
 * leaves the purged out: read past them, a folder whose first 500 rows were
 * tombstones had the notes after them never reached. Collecting stops at
 * {@link SUBTREE_MOST} rows, or while a share of what the transaction may
 * read is still left for the purge.
 */
async function collectSubtree(
  ctx: MutationCtx,
  userId: Id<"users">,
  root: Doc<"folders">,
): Promise<{ folders: Doc<"folders">[]; notes: Doc<"notes">[]; complete: boolean }> {
  const folders: Doc<"folders">[] = [root];
  const notes: Doc<"notes">[] = [];
  const stack = [root.folderId];
  const seen = new Set<string>([root.folderId]);
  let complete = true;

  // Row by row, each read counted: a page of large rows read at once left
  // nothing to purge them with.
  const enough = async (taken: number) => {
    const stop =
      taken >= SUBTREE_PAGE ||
      folders.length + notes.length >= SUBTREE_MOST ||
      (await collectedEnough(ctx));
    if (stop) complete = false;
    return stop;
  };

  while (stack.length > 0 && !(await enough(0))) {
    const current = stack.pop()!;
    let taken = 0;
    for await (const child of ctx.db
      .query("folders")
      .withIndex("by_user_parent_purged", (q) =>
        q.eq("userId", userId).eq("parentId", current).eq("purged", false),
      )) {
      if (!seen.has(child.folderId)) {
        seen.add(child.folderId);
        folders.push(child);
        stack.push(child.folderId);
      }
      if (await enough(++taken)) break;
    }
    taken = 0;
    for await (const note of ctx.db
      .query("notes")
      .withIndex("by_user_folder_purged", (q) =>
        q.eq("userId", userId).eq("folderId", current).eq("purged", false),
      )) {
      notes.push(note);
      if (await enough(++taken)) break;
    }
  }

  return { folders, notes, complete: complete && stack.length === 0 };
}

/**
 * Whether a folder still holds a note, or a folder other than the inbox or
 * the templates (which are never purged, and are not held back for), not
 * purged yet. Read inside the purge, so it sees what the purge has done.
 */
async function holdsAnything(
  ctx: MutationCtx,
  userId: Id<"users">,
  folderId: string,
): Promise<boolean> {
  const note = await ctx.db
    .query("notes")
    .withIndex("by_user_folder_purged", (q) =>
      q.eq("userId", userId).eq("folderId", folderId).eq("purged", false),
    )
    .first();
  if (note) return true;
  const children = await ctx.db
    .query("folders")
    .withIndex("by_user_parent_purged", (q) =>
      q.eq("userId", userId).eq("parentId", folderId).eq("purged", false),
    )
    .take(3);
  return children.some((child) => systemOf(child) === null);
}

/**
 * Whether a purge asked for still applies: the item is in the trash, or the
 * asking device put it there after it was last taken out, by a trashing on
 * its way here still. One taken out of the trash on another device since is
 * left alone: emptying a trash that showed it then would delete it for good.
 */
function stillTrashed(
  row: { deletedAt: number | null; ts: { trash: Stamp } },
  trashedAt: Stamp | undefined,
): boolean {
  if (row.deletedAt !== null) return true;
  return trashedAt !== undefined && isNewer(trashedAt, row.ts.trash);
}

/**
 * One round of a purge: as much of it as one transaction holds.
 *
 * Every round that goes on to another purges something or is done with an
 * id it was asked for. A round that could do neither (a tree too wide or too
 * deep to reach an empty folder in, rows too large to purge any of) was
 * rescheduled as it was, for ever: so a folder whose turn came and that let
 * nothing go is left, and a round with nothing done is the last. Folders go
 * as soon as nothing is left in them, deepest first, rather than all at the
 * end: a tree larger than a round then still goes, a part at a time. What
 * is left is what the next round is given, so none is read again for nothing.
 */
async function purgeTargets(
  ctx: MutationCtx,
  user: Doc<"users">,
  seq: SeqWriter,
  folderIds: string[],
  noteIds: string[],
  trashedAt: Record<string, Stamp> = {},
  /** Asked as a merge asks (see purgeArgs): a note with no entry in it is not purged. */
  seen?: Record<string, Seen>,
): Promise<{
  freed: number;
  progressed: boolean;
  folderIds: string[];
  noteIds: string[];
  kept: string[];
}> {
  let freed = 0;
  const kept: string[] = [];
  let budget = PURGE_BATCH;
  let progressed = false;
  let full = false;

  // Whether every note but the ones going now has reported the files it
  // uses: asked at most once, and only if a file's fate turns on it.
  const purging = new Set(noteIds);
  let reported: Promise<boolean> | null = null;
  const othersReported = () => (reported ??= allNotesReported(ctx, user._id, purging));

  const subtrees = [];
  let reached = 0;
  for (const folderId of folderIds) {
    if (subtrees.length > 0 && (await collectedEnough(ctx))) break;
    reached += 1;
    const root = await ctx.db
      .query("folders")
      .withIndex("by_user_folder", (q) => q.eq("userId", user._id).eq("folderId", folderId))
      .unique();
    if (!root || root.purged || !stillTrashed(root, trashedAt[folderId])) {
      progressed = true;
      continue;
    }
    const subtree = await collectSubtree(ctx, user._id, root);
    for (const note of subtree.notes) purging.add(note.noteId);
    subtrees.push({ folderId, ...subtree });
  }

  const leftFolders: string[] = [];
  for (const { folderId, folders, notes, complete } of subtrees) {
    const turn = !full && budget > 0;
    let purgedHere = false;
    let rootGone = false;
    let notesGone = true;
    for (const note of notes) {
      if (!full && budget > 0 && (await nearLimit(ctx))) full = true;
      if (full || budget <= 0) {
        notesGone = false;
        break;
      }
      freed += await purgeNote(ctx, note, seq, othersReported);
      budget -= 1;
      purgedHere = true;
    }
    // All of it collected and every note in it gone: all its folders go,
    // as they always have. Otherwise those with nothing left in them,
    // deepest first, each after every folder under it.
    const whole = complete && notesGone;
    for (const folder of [...folders].reverse()) {
      if (full) break;
      if (await nearLimit(ctx)) {
        full = true;
        break;
      }
      if (systemOf(folder) !== null) continue;
      if (!whole && (await holdsAnything(ctx, user._id, folder.folderId))) continue;
      await ctx.db.patch(folder._id, {
        purged: true,
        purgedAt: Date.now(),
        name: null,
        nameSealed: undefined,
        seq: seq.next(),
      });
      purgedHere = true;
      if (folder.folderId === folderId) rootGone = true;
    }
    if (purgedHere) progressed = true;
    if (rootGone) continue;
    // Its turn came, and nothing in it could go: asked again, it would go
    // no further. Left, for the person to see still in the trash.
    if (turn && !full && !purgedHere) {
      console.error("trash: a folder in the trash could not be purged", { folders: folders.length });
      progressed = true;
      continue;
    }
    leftFolders.push(folderId);
  }
  leftFolders.push(...folderIds.slice(reached));

  const leftNotes: string[] = [];
  for (const [index, noteId] of noteIds.entries()) {
    if (full || budget <= 0 || (await nearLimit(ctx))) {
      leftNotes.push(...noteIds.slice(index));
      break;
    }
    progressed = true;
    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", noteId))
      .unique();
    const asker = seen?.[noteId];
    if (!note || note.purged) continue;
    if (seen && (!asker || !noteId.startsWith(QUICK_TAB_PREFIX))) {
      // Asked as a merge asks, with nothing said of it, or not a quick note's
      // tab (only those are put into another): not known to be safe to purge.
      kept.push(noteId);
      continue;
    }
    if (!stillTrashed(note, trashedAt[noteId])) {
      // Taken out of the trash meanwhile: said so, to one that asks as a merge does.
      if (asker) kept.push(noteId);
      continue;
    }
    if (asker && (await writtenSince(ctx, note, asker))) {
      kept.push(noteId);
      continue;
    }
    freed += await purgeNote(ctx, note, seq, othersReported, asker ? "merge" : undefined);
    budget -= 1;
  }

  return { freed, progressed, folderIds: leftFolders, noteIds: leftNotes, kept };
}

/** How far the device asking for a purge had a note, and which device it is. */
type Seen = { through: number; deviceId: string };

/**
 * Edits looked at past what the asking device had: more, and the note is
 * taken as written in. A merge leaves a few of its own there (what was
 * stored as the tab closed, and the mark it closed with), each read whole.
 */
const WRITTEN_PROBE = 20;

/** A quick note's tab, the only kind of note put into another (src/lib/quick/todo-id). */
const QUICK_TAB_PREFIX = "quick-tab-";

/**
 * Whether a device other than the one asking wrote in a note past what it
 * had: one of its edits after `through`, or a snapshot past it (the edits
 * it holds no longer say whose they were).
 */
async function writtenSince(ctx: MutationCtx, note: Doc<"notes">, asker: Seen): Promise<boolean> {
  if (note.snapshotSeq > asker.through) return true;
  const later = ctx.db
    .query("noteUpdates")
    .withIndex("by_note_seq", (q) =>
      q.eq("userId", note.userId).eq("noteId", note.noteId).gt("seq", asker.through),
    );
  // Row by row, stopping at the first another device wrote: each may be
  // large. One read near the limit is taken as written in: kept, never lost.
  let read = 0;
  for await (const row of later) {
    if (row.deviceId !== asker.deviceId) return true;
    read += 1;
    if (read >= WRITTEN_PROBE || (await nearLimit(ctx))) return true;
  }
  return false;
}

const purgeArgs = {
  folderIds: v.array(v.string()),
  noteIds: v.array(v.string()),
  /**
   * When the asking device put each of them in the trash, by id. Older
   * clients send nothing, and only what is in the trash here goes.
   */
  trashedAt: v.optional(v.record(v.string(), stampV)),
  /**
   * For a note whose words went into another (a quick note's tab put into
   * another, lib/quick/merge): how far the asking device had it, and which
   * device it is. Not purged, and named in what is answered (`kept`), if
   * another device wrote in it past that: what it wrote would go with it.
   * Nor is a note given without an entry here, once this is given at all.
   * Asked so, a purge is one round: what it did not reach is answered
   * (`left`), for the device to ask again.
   */
  seen: v.optional(v.record(v.string(), v.object({ through: v.number(), deviceId: v.string() }))),
};

/**
 * A round of a purge, and the next one scheduled if there is more and this
 * one got anywhere: one that did nothing would be followed by the same,
 * for ever. What the next round is given is only what is left.
 */
async function purgeRound(
  ctx: MutationCtx,
  user: Doc<"users">,
  args: {
    folderIds: string[];
    noteIds: string[];
    trashedAt?: Record<string, Stamp>;
    seen?: Record<string, Seen>;
  },
  round: number,
): Promise<{ freed: number; more: boolean; kept: string[]; left: string[] }> {
  const seq = await openSeq(ctx, user._id);
  const { freed, progressed, folderIds, noteIds, kept } = await purgeTargets(
    ctx,
    user,
    seq,
    args.folderIds,
    args.noteIds,
    args.trashedAt,
    args.seen,
  );
  if (freed > 0) {
    await ctx.db.patch(user._id, { usedBytes: Math.max(0, user.usedBytes - freed) });
  }
  await seq.commit();
  const more = folderIds.length > 0 || noteIds.length > 0;
  const left = [...folderIds, ...noteIds];
  // Asked as a merge asks: what is left is the asking device's to ask again.
  if (!more || args.seen) return { freed, more, kept, left };
  if (!progressed || round >= MAX_PURGE_ROUNDS) {
    console.error("trash: a purge stopped with more left", {
      round,
      folders: folderIds.length,
      notes: noteIds.length,
    });
    return { freed, more, kept, left };
  }
  const leftIds = new Set(left);
  const trashedAt = args.trashedAt
    ? Object.fromEntries(Object.entries(args.trashedAt).filter(([id]) => leftIds.has(id)))
    : undefined;
  await ctx.scheduler.runAfter(0, internal.trash.purgeMore, {
    userId: user._id,
    folderIds,
    noteIds,
    trashedAt,
    round: round + 1,
  });
  return { freed, more, kept, left: [] };
}

/** Permanent delete from the trash screen. */
export const purge = mutation({
  args: purgeArgs,
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (
      !withinLimits(args) ||
      Object.keys(args.trashedAt ?? {}).length > 2 * MAX_PURGE_IDS ||
      Object.keys(args.seen ?? {}).length > MAX_PURGE_IDS
    ) {
      throw new ConvexError({ code: "INVALID", message: "削除する項目の指定が正しくありません。" });
    }
    await spend(ctx, "purges", user._id);
    // Past the most one purge takes, the rest stays in the trash, for the
    // next time it is emptied.
    const asked = {
      ...args,
      folderIds: args.folderIds.slice(0, MAX_PURGE_IDS),
      noteIds: args.noteIds.slice(0, MAX_PURGE_IDS),
    };
    const { freed, more, kept, left } = await purgeRound(ctx, user, asked, 1);
    const all = args.folderIds.length + args.noteIds.length;
    const taken = asked.folderIds.length + asked.noteIds.length;
    // Older clients read only `freed` and `complete`.
    return {
      freed,
      complete: !more && taken === all,
      kept,
      left: [...left, ...args.folderIds.slice(MAX_PURGE_IDS), ...args.noteIds.slice(MAX_PURGE_IDS)],
    };
  },
});

export const purgeMore = internalMutation({
  args: { userId: v.id("users"), ...purgeArgs, round: v.optional(v.number()) },
  handler: async (ctx, { userId, round, ...args }) => {
    const user = await ctx.db.get(userId);
    if (!user) return;
    await purgeRound(ctx, user, args, round ?? 1);
  },
});

/**
 * Deletes trashed items whose retention window has closed.
 *
 * Retention is a per-user setting, so the scan takes everything older than the
 * shortest possible window and then checks each row against its own owner's
 * choice. Each table is gone through a page at a time to its end: items of
 * someone keeping their trash longer, oldest first, would otherwise fill
 * every page and keep anyone else's from ever being reached.
 */
export const purgeExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const table of ["notes", "folders"] as const) {
      await ctx.scheduler.runAfter(0, internal.trash.purgeExpiredPage, { table, cursor: null });
    }
  },
});

/** Rows of trash looked at per page by {@link purgeExpiredPage}. */
const EXPIRED_PAGE = 200;
const EXPIRED_PAGE_BYTES = 4 * 1024 * 1024;

export const purgeExpiredPage = internalMutation({
  args: {
    table: v.union(v.literal("notes"), v.literal("folders")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { table, cursor }) => {
    const now = Date.now();
    const scanCutoff = now - MIN_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const page = await ctx.db
      .query(table)
      .withIndex("by_purge", (q) =>
        q.eq("purged", false).gt("deletedAt", 0).lt("deletedAt", scanCutoff),
      )
      // Cut short by bytes too: a page of large rows read past what one
      // transaction may, failed whole each day, and nothing after it was reached.
      .paginate({ numItems: EXPIRED_PAGE, cursor, maximumBytesRead: EXPIRED_PAGE_BYTES });

    const retention = new Map<Id<"users">, number | null>();
    const byUser = new Map<Id<"users">, string[]>();
    for (const row of page.page) {
      if (row.deletedAt === null) continue;
      if (!retention.has(row.userId)) {
        const user = await ctx.db.get(row.userId);
        retention.set(row.userId, user ? user.settings.trashRetentionDays : null);
      }
      const days = retention.get(row.userId);
      if (days == null || row.deletedAt >= now - days * 24 * 60 * 60 * 1000) continue;
      const id = "noteId" in row ? row.noteId : row.folderId;
      byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), id]);
    }

    for (const [userId, ids] of byUser) {
      await ctx.scheduler.runAfter(0, internal.trash.purgeMore, {
        userId,
        folderIds: table === "folders" ? ids : [],
        noteIds: table === "notes" ? ids : [],
      });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.trash.purgeExpiredPage, {
        table,
        cursor: page.continueCursor,
      });
    }
    return { users: byUser.size };
  },
});

/** Tombstones of notes, and of folders, looked at per run; it runs again at once while there are more. */
const TOMBSTONE_BATCH = 300;

/**
 * Drops tombstones old enough that no realistic client is still behind them.
 * A device offline longer than this resets its cursor and resyncs from scratch.
 *
 * Old enough is counted from the purge: not from the last edit, which may be
 * long before, nor from the trashing, which a folder purged with its parent
 * never had. A tombstone from before purges were dated is dated when first
 * seen here, so it too is kept the whole time from now.
 */
export const dropOldTombstones = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const cutoff = now - TOMBSTONE_MS;
    let removed = 0;
    let full = false;
    for (const table of ["notes", "folders"] as const) {
      const undated = await ctx.db
        .query(table)
        .withIndex("by_purged_at", (q) => q.eq("purged", true).eq("purgedAt", undefined))
        .take(TOMBSTONE_BATCH);
      for (const row of undated) await ctx.db.patch(row._id, { purgedAt: now });
      const old = await ctx.db
        .query(table)
        .withIndex("by_purged_at", (q) =>
          q.eq("purged", true).gt("purgedAt", 0).lt("purgedAt", cutoff),
        )
        .take(TOMBSTONE_BATCH);
      for (const row of old) await ctx.db.delete(row._id);
      removed += old.length;
      full ||= undated.length === TOMBSTONE_BATCH || old.length === TOMBSTONE_BATCH;
    }
    if (full) await ctx.scheduler.runAfter(0, internal.trash.dropOldTombstones, {});
    // Files deleted as long ago, in batches of their own until none are left.
    else await ctx.scheduler.runAfter(0, internal.trash.dropOldFileTombstones, {});
    return { removed };
  },
});

/** Tombstones of files taken per run; it runs again at once while there are more. */
const FILE_TOMBSTONE_BATCH = 300;

/**
 * Drops the rows of files deleted more than {@link TOMBSTONE_MS} ago. Their
 * bytes were given back when they were deleted.
 */
export const dropOldFileTombstones = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - TOMBSTONE_MS;
    const files = await ctx.db
      .query("attachments")
      .withIndex("by_deleted_at", (q) => q.gt("deletedAt", 0).lt("deletedAt", cutoff))
      .take(FILE_TOMBSTONE_BATCH);
    for (const row of files) {
      if (row.storageId) await ctx.storage.delete(row.storageId);
      await ctx.db.delete(row._id);
    }
    if (files.length === FILE_TOMBSTONE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.trash.dropOldFileTombstones, {});
    }
    return { removed: files.length };
  },
});
