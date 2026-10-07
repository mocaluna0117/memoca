import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { type MutationCtx, mutation, query } from "./_generated/server";
import {
  COMPACT_UPDATE_BYTES,
  COMPACT_UPDATE_COUNT,
  MAX_FOLDER_DEPTH,
  PULL_BYTE_BUDGET,
  PULL_PAGE_LIMIT,
  UPDATE_APP,
  UPDATE_INLINE_LIMIT,
} from "./lib/constants";
import { uploadedSize } from "./lib/files";
import { systemOf } from "./lib/folders";
import { ZERO_STAMP, type Stamp, isFromTheFuture, isNewer } from "./lib/hlc";
import { MAX_ID, withinLimits } from "./lib/limits";
import { PER_OP_BYTES, bytesIn, spend } from "./lib/rateLimits";
import { type Op, type OpResult, opV } from "./lib/ops";
import { type SeqWriter, openSeq } from "./lib/seq";
import { getUser, requireUser } from "./lib/user";

/* -------------------------------------------------------------------------- */
/*  Pull                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Everything that changed after `since`, as one reactive subscription.
 *
 * Each table is paged independently, which creates a trap: advancing the cursor
 * to the highest sequence seen would skip rows in whichever table filled its
 * page first. So the cursor moves only as far as the *lowest* end-of-page among
 * the tables that were full, and rows beyond that are dropped and re-sent next
 * round.
 */
/** Bytes of snapshots one pull reads for their headers, past which the page ends there. */
const SNAPSHOTS_READ_BUDGET = 2 * 1024 * 1024;

export const pull = query({
  args: {
    since: v.number(),
    limit: v.optional(v.number()),
    /**
     * The asking device: its own updates come back without their bytes (it
     * has them), which halved what a device typing on downloaded. Older
     * clients leave it out and get everything, as before.
     */
    deviceId: v.optional(v.string()),
    /**
     * Sent by clients that keep what was written in a quick note tab and
     * not sent as it is deleted for good, put into another tab (see
     * {@link heldForOlder}). Older clients leave it out.
     */
    mergeAware: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    // Returns null rather than throwing while the client is signed out or its
    // token has not attached yet. A subscription that throws is a subscription
    // that stops delivering, and this one runs from the moment the app starts,
    // including before the auth token lands on a cold load.
    const user = await getUser(ctx);
    if (!user) return null;
    const asked = Number.isFinite(args.limit) ? args.limit! : PULL_PAGE_LIMIT;
    const limit = Math.min(Math.max(Math.floor(asked), 1), 500);
    const since = Math.max(args.since, 0);
    const userId = user._id;

    const head = await ctx.db
      .query("syncHeads")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    const headSeq = head?.seq ?? 0;

    // Notes first, a row at a time: an older client is held just before the
    // first quick note tab deleted for good as it was put into another (see
    // heldForOlder), and nothing past it is read, in any table. Held where
    // it is, it is asked again as anything of the account changes: one row
    // read, not a page of each table every time.
    const noteRows: Doc<"notes">[] = [];
    let heldAt: number | undefined;
    for await (const row of ctx.db
      .query("notes")
      .withIndex("by_user_seq", (q) => q.eq("userId", userId).gt("seq", since))) {
      if (!args.mergeAware && heldForOlder(row)) {
        heldAt = row.seq;
        break;
      }
      noteRows.push(row);
      if (noteRows.length >= limit) break;
    }
    const before = heldAt ?? Number.MAX_SAFE_INTEGER;
    // Written out per table rather than through a generic helper: the index
    // range builder's types are table-specific and do not survive a type
    // parameter.
    const folderRows = await ctx.db
      .query("folders")
      .withIndex("by_user_seq", (q) =>
        q.eq("userId", userId).gt("seq", since).lt("seq", before),
      )
      .take(limit);
    // Updates and snapshots a row at a time, and no further than is sent:
    // the updates past the byte budget, and the snapshots' bytes (sent as
    // headers only), were read whole all the same, 15 MB a call to send a
    // few kilobytes.
    // Yjs payloads are the only rows big enough to blow a response budget, so
    // they get a byte cap on top of the row cap. At least one always goes
    // through, otherwise an oversized update would wedge the cursor forever.
    const updateRows: Doc<"noteUpdates">[] = [];
    let spent = 0;
    let updatesTruncated = false;
    for await (const row of ctx.db
      .query("noteUpdates")
      .withIndex("by_user_seq", (q) =>
        q.eq("userId", userId).gt("seq", since).lt("seq", before),
      )) {
      if (updateRows.length > 0 && spent + row.size > PULL_BYTE_BUDGET) {
        updatesTruncated = true;
        break;
      }
      updateRows.push(row);
      spent += row.size;
      if (updateRows.length >= limit) break;
    }
    const snapshotRows: Doc<"noteSnapshots">[] = [];
    let snapshotBytes = 0;
    let snapshotsFull = false;
    for await (const row of ctx.db
      .query("noteSnapshots")
      .withIndex("by_user_seq", (q) =>
        q.eq("userId", userId).gt("seq", since).lt("seq", before),
      )) {
      snapshotRows.push(row);
      snapshotBytes += row.payload?.byteLength ?? 0;
      if (snapshotRows.length >= limit || snapshotBytes >= SNAPSHOTS_READ_BUDGET) {
        snapshotsFull = true;
        break;
      }
    }
    const attachmentRows = await ctx.db
      .query("attachments")
      .withIndex("by_user_seq", (q) =>
        q.eq("userId", userId).gt("seq", since).lt("seq", before),
      )
      .take(limit);

    const pages: { rows: { seq: number }[]; full: boolean }[] = [
      { rows: folderRows, full: folderRows.length >= limit },
      { rows: noteRows, full: noteRows.length >= limit },
      { rows: updateRows, full: updatesTruncated || updateRows.length >= limit },
      { rows: snapshotRows, full: snapshotsFull },
      { rows: attachmentRows, full: attachmentRows.length >= limit },
    ];

    let cursor = Number.POSITIVE_INFINITY;
    let maxSeen = since;
    for (const page of pages) {
      for (const row of page.rows) if (row.seq > maxSeen) maxSeen = row.seq;
      if (page.full && page.rows.length > 0) {
        cursor = Math.min(cursor, page.rows[page.rows.length - 1]!.seq);
      }
    }
    // Held (see heldForOlder), with no table's page full: every table was
    // read whole up to it, so the cursor goes to just before it (not only
    // as far as the last row read, past which nothing would ever come, and
    // which the client would ask from again at once, for ever).
    const held = heldAt !== undefined && !Number.isFinite(cursor) ? heldAt - 1 : undefined;
    if (held !== undefined) cursor = held;
    else if (!Number.isFinite(cursor)) cursor = Math.max(maxSeen, since);

    const upTo = <T extends { seq: number }>(rows: T[]) => rows.filter((r) => r.seq <= cursor);

    return {
      headSeq,
      cursor,
      // Held, it is told it is caught up: told it is not, it asks again at
      // once from the same place, and again, for ever.
      complete: held !== undefined || cursor >= headSeq,
      serverTime: Date.now(),
      folders: upTo(folderRows).map(publicFolder),
      notes: upTo(noteRows).map(publicNote),
      updates: upTo(updateRows).map((r) => ({
        noteId: r.noteId,
        opId: r.opId,
        deviceId: r.deviceId,
        keyEpoch: r.keyEpoch,
        // Its own, sent back as a header: the device has the bytes.
        ...(args.deviceId !== undefined && r.deviceId === args.deviceId
          ? {}
          : { payload: r.payload, iv: r.iv }),
        seq: r.seq,
        /**
         * When it reached the server: what the note's place in a list on
         * other devices goes by. Without it, a device stamped the note with
         * the time it took the update in, and every note came up "たった今"
         * on a device signing in.
         */
        at: r._creationTime,
      })),
      // Headers only. The payload is fetched through notes.getBodies, and only
      // by devices whose local copy is actually behind the snapshot.
      snapshots: upTo(snapshotRows).map((r) => ({
        noteId: r.noteId,
        keyEpoch: r.keyEpoch,
        coversThroughSeq: r.coversThroughSeq,
        size: r.size,
        seq: r.seq,
      })),
      attachments: upTo(attachmentRows).map(publicAttachment),
    };
  },
});

/**
 * Where an older client is held in its pull, if it is: just before the
 * first quick note tab deleted for good as it was put into another
 * (src/lib/quick/merge), up to `cursor`. Such a client, taking the
 * deletion in, lets go of what it wrote in the tab and had not sent, and
 * drops it as the server refuses it; a client that knows of it keeps that
 * as a tab of its own (src/lib/quick/rescue). Held, it takes in nothing
 * past it, and what it sends to the tab waits (see {@link refuseOlder},
 * and attachments.reserve), until it is loaded anew as a newer client,
 * which it is offered.
 */
function heldForOlder(row: Doc<"notes">): boolean {
  return row.purged && row.purgedFor === "merge";
}

/**
 * Whether what an older client (see {@link heldForOlder}) sends to a note
 * is for a quick note tab deleted for good as it was put into another:
 * refused as "purged", it would let go of it.
 */
function forMergedOlder(session: Session, note: Doc<"notes"> | null): boolean {
  return !session.mergeAware && note?.purged === true && note.purgedFor === "merge";
}



export function publicFolder(f: Doc<"folders">) {
  return {
    folderId: f.folderId,
    parentId: f.parentId,
    name: f.name,
    nameSealed: f.nameSealed,
    icon: f.icon,
    sortKey: f.sortKey,
    locked: f.locked,
    pinned: f.pinned ?? false,
    system: systemOf(f),
    deletedAt: f.deletedAt,
    purged: f.purged,
    ts: f.ts,
    seq: f.seq,
  };
}

export function publicNote(n: Doc<"notes">) {
  return {
    noteId: n.noteId,
    folderId: n.folderId,
    kind: n.kind,
    title: n.title,
    titleSealed: n.titleSealed,
    preview: n.preview,
    pinned: n.pinned,
    pinKey: n.pinKey,
    sortKey: n.sortKey,
    locked: n.locked,
    keyEpoch: n.keyEpoch,
    wrappedKey: n.wrappedKey,
    deletedAt: n.deletedAt,
    purged: n.purged,
    purgedFor: n.purgedFor,
    lastUpdateSeq: n.lastUpdateSeq,
    snapshotSeq: n.snapshotSeq,
    refsThroughSeq: n.refsThroughSeq,
    lockOrigin: n.lockOrigin,
    unlockProof: n.unlockProof,
    ts: n.ts,
    seq: n.seq,
    updatedAt: n.updatedAt,
  };
}

export function publicAttachment(a: Doc<"attachments">) {
  return {
    attachmentId: a.attachmentId,
    noteId: a.noteId,
    status: a.status,
    bytes: a.bytes,
    mime: a.mime,
    name: a.name,
    metaSealed: a.metaSealed,
    locked: a.locked,
    wrappedKey: a.wrappedKey,
    contentIv: a.contentIv,
    width: a.width,
    height: a.height,
    deletedAt: a.deletedAt,
    seq: a.seq,
  };
}

/** Ids asked about per call to {@link missing}, of each kind. */
const MISSING_BATCH = 200;

/**
 * Which of the folders and notes a device holds the server has no row of at
 * all, not even a tombstone.
 *
 * A tombstone is kept only so long, and a device behind for longer never
 * hears of the purge: it asks this after pulling everything again, and lets
 * go of what is named.
 */
export const missing = query({
  args: { folderIds: v.array(v.string()), noteIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const user = await getUser(ctx);
    if (!user) return null;
    if (args.folderIds.length > MISSING_BATCH || args.noteIds.length > MISSING_BATCH) {
      throw new Error(`At most ${MISSING_BATCH} ids of each kind`);
    }
    const folderIds: string[] = [];
    for (const folderId of args.folderIds) {
      const row = await ctx.db
        .query("folders")
        .withIndex("by_user_folder", (q) => q.eq("userId", user._id).eq("folderId", folderId))
        .unique();
      if (!row) folderIds.push(folderId);
    }
    const noteIds: string[] = [];
    for (const noteId of args.noteIds) {
      const row = await ctx.db
        .query("notes")
        .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", noteId))
        .unique();
      if (!row) noteIds.push(noteId);
    }
    return { folderIds, noteIds };
  },
});

/* -------------------------------------------------------------------------- */
/*  Push                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Tracks quota movement so the user row is patched once per mutation instead of
 * once per operation.
 */
type Session = {
  user: Doc<"users">;
  usedDelta: number;
  reservedDelta: number;
  /** A client that knows of quick note tabs deleted so (see heldForOlder). */
  mergeAware: boolean;
};

const ok = (opId: string): OpResult => ({ opId, status: "ok" });
const reject = (opId: string, reason: string): OpResult => ({
  opId,
  status: "rejected",
  reason,
});

export const push = mutation({
  args: {
    deviceId: v.string(),
    ops: v.array(opV),
    /** As pull's: older clients leave it out (see heldForOlder). */
    mergeAware: v.optional(v.boolean()),
  },
  handler: async (ctx, { deviceId, ops, mergeAware }) => {
    const user = await requireUser(ctx);
    // Also a field name in syncHeads, which holds those to 1024 characters:
    // past that, every later push of the account failed.
    if (deviceId.length > MAX_ID) {
      throw new ConvexError({ code: "BAD_DEVICE", message: "端末の ID が長すぎます。" });
    }
    // Before anything is written: refused, the push writes nothing, and the
    // device sends it again once it may (lib/sync/engine).
    await spend(
      ctx,
      "noteBytes",
      user._id,
      ops.reduce((sum, op) => sum + PER_OP_BYTES + bytesIn(op), 0),
    );
    const seq = await openSeq(ctx, user._id);
    const now = Date.now();
    const session: Session = {
      user,
      usedDelta: 0,
      reservedDelta: 0,
      mergeAware: mergeAware === true,
    };
    const results: OpResult[] = [];
    const shouldCompact = new Set<string>();

    for (const op of ops) {
      results.push(
        withinLimits(op)
          ? await applyOp(ctx, session, seq, deviceId, now, op, shouldCompact)
          : reject(op.opId, "tooLong"),
      );
    }

    if (session.usedDelta !== 0 || session.reservedDelta !== 0) {
      await ctx.db.patch(user._id, {
        usedBytes: Math.max(0, user.usedBytes + session.usedDelta),
        reservedBytes: Math.max(0, user.reservedBytes + session.reservedDelta),
      });
    }
    await seq.commit(deviceId);

    // Another device pushing recently is the cue for this one to poll fast;
    // it costs nothing extra because the head document is already loaded.
    const peers = seq.otherDevices(deviceId).filter(([, at]) => now - at < 3 * 60_000).length;

    return {
      results,
      headSeq: seq.peek(),
      shouldCompact: [...shouldCompact],
      activePeers: peers,
      serverTime: now,
    };
  },
});

async function applyOp(
  ctx: MutationCtx,
  session: Session,
  seq: SeqWriter,
  deviceId: string,
  now: number,
  op: Op,
  shouldCompact: Set<string>,
): Promise<OpResult> {
  switch (op.kind) {
    case "folder":
      return applyFolderOp(ctx, session, seq, deviceId, now, op);
    case "note":
      return applyNoteOp(ctx, session, seq, deviceId, now, op);
    case "update":
      return applyUpdateOp(ctx, session, seq, deviceId, now, op, shouldCompact);
    case "attachment.commit":
      return applyAttachmentCommit(ctx, session, seq, op);
    case "attachment.sweep":
      // Accepted and ignored; no client sends it. It judged a file by one
      // note's use, which would delete a file copied into another note. Uses
      // are reported through attachments.reportRefs instead.
      return ok(op.opId);
  }
}

const getFolder = (ctx: MutationCtx, userId: Id<"users">, folderId: string) =>
  ctx.db
    .query("folders")
    .withIndex("by_user_folder", (q) => q.eq("userId", userId).eq("folderId", folderId))
    .unique();

const getNote = (ctx: MutationCtx, userId: Id<"users">, noteId: string) =>
  ctx.db
    .query("notes")
    .withIndex("by_user_note", (q) => q.eq("userId", userId).eq("noteId", noteId))
    .unique();

function futureStamp(now: number, ...stamps: (Stamp | undefined)[]): boolean {
  return stamps.some((s) => s && isFromTheFuture(s, now));
}

async function applyFolderOp(
  ctx: MutationCtx,
  session: Session,
  seq: SeqWriter,
  deviceId: string,
  now: number,
  op: Extract<Op, { kind: "folder" }>,
): Promise<OpResult> {
  if (futureStamp(now, op.name?.ts, op.place?.ts, op.trash?.ts, op.pin?.ts)) {
    return reject(op.opId, "clockSkew");
  }
  const existing = await getFolder(ctx, session.user._id, op.folderId);

  if (!existing) {
    if (!op.create) return reject(op.opId, "unknownFolder");
    const base: Stamp = { t: 0, d: deviceId };
    await ctx.db.insert("folders", {
      userId: session.user._id,
      folderId: op.folderId,
      parentId: op.place?.parentId ?? op.create.parentId,
      name: op.name?.sealed ? null : (op.name?.value ?? ""),
      nameSealed: op.name?.sealed,
      icon: op.name?.icon ?? null,
      sortKey: op.place?.sortKey ?? op.create.sortKey,
      locked: false,
      pinned: op.pin?.pinned ?? false,
      system: systemOf(op.create),
      deletedAt: op.trash?.deletedAt ?? null,
      purged: false,
      ts: {
        name: op.name?.ts ?? base,
        place: op.place?.ts ?? base,
        trash: op.trash?.ts ?? base,
        lock: base,
        pin: op.pin?.ts ?? base,
      },
      deviceId,
      seq: seq.next(),
    });
    return ok(op.opId);
  }

  if (existing.purged) return reject(op.opId, "purged");

  const ts = { ...existing.ts };
  const patch: Partial<Doc<"folders">> = {};
  let changed = false;
  let moved = false;

  if (op.name && isNewer(op.name.ts, ts.name)) {
    patch.name = op.name.sealed ? null : op.name.value;
    patch.nameSealed = op.name.sealed;
    patch.icon = op.name.icon;
    ts.name = op.name.ts;
    changed = true;
  }
  if (op.place && isNewer(op.place.ts, ts.place)) {
    if (op.place.parentId === op.folderId) return reject(op.opId, "selfParent");
    patch.parentId = op.place.parentId;
    patch.sortKey = op.place.sortKey;
    ts.place = op.place.ts;
    changed = true;
    moved = true;
  }
  if (op.trash && isNewer(op.trash.ts, ts.trash)) {
    if (systemOf(existing) !== null && op.trash.deletedAt !== null) {
      return reject(op.opId, "systemFolder");
    }
    patch.deletedAt = op.trash.deletedAt;
    ts.trash = op.trash.ts;
    changed = true;
  }
  if (op.pin && isNewer(op.pin.ts, ts.pin ?? { t: 0, d: "" })) {
    patch.pinned = op.pin.pinned;
    ts.pin = op.pin.ts;
    changed = true;
  }

  if (!changed) return ok(op.opId);

  await ctx.db.patch(existing._id, { ...patch, ts, deviceId, seq: seq.next() });

  if (moved) {
    const repaired = await repairCycle(ctx, session.user._id, op.folderId, seq, deviceId, now);
    if (repaired) return { opId: op.opId, status: "ok", reason: "repaired" };
  }
  return ok(op.opId);
}

/**
 * Two devices can each move a folder under the other while offline. Whichever
 * write lands second sees the first (the sequence head serialises them), so the
 * cycle is detectable here; we break it by reparenting to the root rather than
 * leaving an orphaned island the UI could never render.
 *
 * The repair is stamped later than the move it undoes. The device that made
 * that move holds it under the move's own stamp, and takes in only a newer
 * one: under the same stamp, it would keep its half of the cycle and lose
 * both folders from its tree.
 */
async function repairCycle(
  ctx: MutationCtx,
  userId: Id<"users">,
  folderId: string,
  seq: SeqWriter,
  deviceId: string,
  now: number,
): Promise<boolean> {
  const seen = new Set<string>([folderId]);
  let current = await getFolder(ctx, userId, folderId);
  let depth = 0;
  while (current?.parentId) {
    if (seen.has(current.parentId) || ++depth > MAX_FOLDER_DEPTH) {
      const self = await getFolder(ctx, userId, folderId);
      if (self) {
        const place = { t: Math.max(now, self.ts.place.t + 1), d: deviceId };
        await ctx.db.patch(self._id, {
          parentId: null,
          ts: { ...self.ts, place },
          deviceId,
          seq: seq.next(),
        });
      }
      return true;
    }
    seen.add(current.parentId);
    current = await getFolder(ctx, userId, current.parentId);
  }
  return false;
}

async function applyNoteOp(
  ctx: MutationCtx,
  session: Session,
  seq: SeqWriter,
  deviceId: string,
  now: number,
  op: Extract<Op, { kind: "note" }>,
): Promise<OpResult> {
  if (
    futureStamp(
      now,
      op.title?.ts,
      op.preview?.ts,
      op.place?.ts,
      op.pin?.ts,
      op.pinPlace?.ts,
      op.trash?.ts,
      op.create?.lock?.ts,
    )
  ) {
    return reject(op.opId, "clockSkew");
  }
  const existing = await getNote(ctx, session.user._id, op.noteId);

  if (!existing && op.create?.lock) {
    const { lock } = op.create;
    if (!Number.isInteger(lock.keyEpoch) || lock.keyEpoch < 1) return reject(op.opId, "badEpoch");
    if (op.title && !op.title.sealed) return reject(op.opId, "plaintextIntoLockedNote");
    const base: Stamp = { t: 0, d: deviceId };
    await ctx.db.insert("notes", {
      userId: session.user._id,
      noteId: op.noteId,
      folderId: op.place?.folderId ?? op.create.folderId,
      kind: op.create.noteKind,
      title: null,
      titleSealed: op.title?.sealed,
      preview: null,
      pinned: op.pin?.pinned ?? false,
      pinKey: op.pinPlace?.key,
      sortKey: op.place?.sortKey ?? op.create.sortKey,
      locked: true,
      keyEpoch: lock.keyEpoch,
      wrappedKey: lock.wrappedKey,
      lockOrigin: "folder",
      deletedAt: op.trash?.deletedAt ?? null,
      purged: false,
      lastUpdateSeq: 0,
      snapshotSeq: 0,
      // A new note uses no files yet: already up to date.
      refsThroughSeq: 0,
      sinceSnapshot: { count: 0, bytes: 0 },
      bodyBytes: 0,
      ts: {
        title: op.title?.ts ?? base,
        preview: op.preview?.ts ?? base,
        place: op.place?.ts ?? base,
        pin: op.pin?.ts ?? base,
        pinPlace: op.pinPlace?.ts,
        trash: op.trash?.ts ?? base,
        lock: lock.ts,
      },
      deviceId,
      seq: seq.next(),
      updatedAt: now,
    });
    return ok(op.opId);
  }

  if (!existing) {
    if (!op.create) return reject(op.opId, "unknownNote");
    const base: Stamp = { t: 0, d: deviceId };
    await ctx.db.insert("notes", {
      userId: session.user._id,
      noteId: op.noteId,
      folderId: op.place?.folderId ?? op.create.folderId,
      kind: op.create.noteKind,
      title: op.title?.sealed ? null : (op.title?.value ?? ""),
      titleSealed: op.title?.sealed,
      preview: op.title?.preview ?? null,
      pinned: op.pin?.pinned ?? false,
      pinKey: op.pinPlace?.key,
      sortKey: op.place?.sortKey ?? op.create.sortKey,
      locked: false,
      keyEpoch: 0,
      deletedAt: op.trash?.deletedAt ?? null,
      purged: false,
      lastUpdateSeq: 0,
      snapshotSeq: 0,
      // A new note uses no files yet: already up to date.
      refsThroughSeq: 0,
      sinceSnapshot: { count: 0, bytes: 0 },
      bodyBytes: 0,
      ts: {
        title: op.title?.ts ?? base,
        preview: op.preview?.ts ?? base,
        place: op.place?.ts ?? base,
        pin: op.pin?.ts ?? base,
        pinPlace: op.pinPlace?.ts,
        trash: op.trash?.ts ?? base,
        lock: base,
      },
      deviceId,
      seq: seq.next(),
      updatedAt: now,
    });
    return ok(op.opId);
  }

  if (existing.purged) return reject(op.opId, "purged");

  const ts = { ...existing.ts };
  const patch: Partial<Doc<"notes">> = {};
  let changed = false;
  // Only a change to the note's words counts as an edit. Moving, pinning or
  // trashing it leaves "last updated" alone, so filing a note away does not
  // shoot it to the top of every list as if it had just been written.
  let edited = false;

  if (op.title && isNewer(op.title.ts, ts.title)) {
    if (existing.locked && !op.title.sealed) return reject(op.opId, "plaintextIntoLockedNote");
    patch.title = op.title.sealed ? null : op.title.value;
    patch.titleSealed = op.title.sealed;
    patch.preview = op.title.preview;
    ts.title = op.title.ts;
    ts.preview = op.title.ts;
    changed = true;
    edited = true;
  }
  if (op.preview && isNewer(op.preview.ts, ts.preview ?? ZERO_STAMP)) {
    // Never touches the title: that is the whole point of the separate group.
    patch.preview = existing.locked ? null : op.preview.value;
    ts.preview = op.preview.ts;
    changed = true;
    edited = true;
  }
  if (op.place && isNewer(op.place.ts, ts.place)) {
    patch.folderId = op.place.folderId;
    patch.sortKey = op.place.sortKey;
    ts.place = op.place.ts;
    changed = true;
  }
  if (op.pin && isNewer(op.pin.ts, ts.pin)) {
    patch.pinned = op.pin.pinned;
    ts.pin = op.pin.ts;
    changed = true;
  }
  if (op.pinPlace && isNewer(op.pinPlace.ts, ts.pinPlace ?? ZERO_STAMP)) {
    patch.pinKey = op.pinPlace.key;
    ts.pinPlace = op.pinPlace.ts;
    changed = true;
  }
  if (op.trash && isNewer(op.trash.ts, ts.trash)) {
    patch.deletedAt = op.trash.deletedAt;
    ts.trash = op.trash.ts;
    changed = true;
  }

  if (!changed) return ok(op.opId);

  await ctx.db.patch(existing._id, {
    ...patch,
    ts,
    deviceId,
    seq: seq.next(),
    ...(edited ? { updatedAt: now } : {}),
  });
  return ok(op.opId);
}

async function applyUpdateOp(
  ctx: MutationCtx,
  session: Session,
  seq: SeqWriter,
  deviceId: string,
  now: number,
  op: Extract<Op, { kind: "update" }>,
  shouldCompact: Set<string>,
): Promise<OpResult> {
  const replay = await ctx.db
    .query("noteUpdates")
    .withIndex("by_user_op", (q) => q.eq("userId", session.user._id).eq("opId", op.opId))
    .unique();
  if (replay) return ok(op.opId);

  const note = await getNote(ctx, session.user._id, op.noteId);
  if (!note) return reject(op.opId, "unknownNote");
  // An older client sets an edit refused as too large aside at once, and
  // keeps it: sent again by hand, or let go of as the deletion comes in,
  // once it is loaded anew.
  if (forMergedOlder(session, note)) return reject(op.opId, "tooLarge");
  if (note.purged) return reject(op.opId, "purged");
  // The epoch is the fence that stops a device which has not noticed a lock
  // from writing readable content to the server.
  if (note.keyEpoch !== op.keyEpoch) return reject(op.opId, "epochMismatch");
  if (note.locked && !op.iv) return reject(op.opId, "plaintextIntoLockedNote");
  if (!note.locked && op.iv) return reject(op.opId, "ciphertextIntoPlainNote");

  const size = op.payload.byteLength;
  // Refused, not thrown on: thrown on, the whole push would fail, and the
  // client would send it again and again with everything after it.
  if (size > UPDATE_INLINE_LIMIT) return reject(op.opId, "tooLarge");
  const { user, usedDelta, reservedDelta } = session;
  // Written so that anything not a number refuses rather than lets through.
  if (!(user.usedBytes + usedDelta + user.reservedBytes + reservedDelta + size <= user.quotaBytes)) {
    return reject(op.opId, "quotaExceeded");
  }

  const updateSeq = seq.next();
  await ctx.db.insert("noteUpdates", {
    userId: user._id,
    noteId: op.noteId,
    opId: op.opId,
    deviceId,
    keyEpoch: op.keyEpoch,
    payload: op.payload,
    iv: op.iv,
    size,
    seq: updateSeq,
  });

  const sinceSnapshot = {
    count: note.sinceSnapshot.count + 1,
    bytes: note.sinceSnapshot.bytes + size,
  };
  // The note row is deliberately not given a new sequence: peers learn about
  // the change from the update row itself, so bumping it would double the
  // feed for no new information.
  await ctx.db.patch(note._id, {
    lastUpdateSeq: updateSeq,
    sinceSnapshot,
    bodyBytes: note.bodyBytes + size,
    updatedAt: now,
  });
  session.usedDelta += size;

  if (
    sinceSnapshot.count >= COMPACT_UPDATE_COUNT ||
    sinceSnapshot.bytes >= COMPACT_UPDATE_BYTES
  ) {
    shouldCompact.add(op.noteId);
  }
  return ok(op.opId);
}

async function applyAttachmentCommit(
  ctx: MutationCtx,
  session: Session,
  seq: SeqWriter,
  op: Extract<Op, { kind: "attachment.commit" }>,
): Promise<OpResult> {
  const row = await ctx.db
    .query("attachments")
    .withIndex("by_user_attachment", (q) =>
      q.eq("userId", session.user._id).eq("attachmentId", op.attachmentId),
    )
    .unique();
  if (!row) return reject(op.opId, "unknownAttachment");
  if (row.status === "committed") return ok(op.opId);
  if (row.status === "orphan") return reject(op.opId, "reservationExpired");
  if (row.deletedAt !== null) {
    if (forMergedOlder(session, await getNote(ctx, session.user._id, row.noteId))) {
      throw new ConvexError(UPDATE_APP);
    }
    // Its note was purged while it was on its way: the row is only a
    // tombstone now. The upload is not kept, and the room it held goes back.
    // Unless another row holds the file already: then it is that row's.
    if ((await uploadedSize(ctx, session.user._id, op.storageId)) !== null) await ctx.storage.delete(op.storageId);
    await ctx.db.patch(row._id, { status: "orphan", expiresAt: null, seq: seq.next() });
    session.reservedDelta -= row.reservedBytes;
    return reject(op.opId, "unknownAttachment");
  }

  // A plaintext file for a note locked while it was on its way: the lock
  // let an upload whose reservation had run out go (vault
  // plaintextAttachmentsLeft). Not kept: the bytes go, and the device is
  // told to start again, when it is told the note is locked and encrypts.
  if (!row.locked && (await getNote(ctx, session.user._id, row.noteId))?.locked) {
    if ((await uploadedSize(ctx, session.user._id, op.storageId)) !== null) {
      await ctx.storage.delete(op.storageId);
    }
    await ctx.db.patch(row._id, { status: "orphan", expiresAt: null, seq: seq.next() });
    session.reservedDelta -= row.reservedBytes;
    return reject(op.opId, "reservationExpired");
  }

  // Trust the file, not the client: the declared size was only a reservation.
  // And a file another row (a file, a snapshot, a version, anyone's) holds
  // already is not taken under this one: deleted under either, it would be
  // gone from the other, and this one could read what is not its own.
  if (!(await ctx.db.system.get(op.storageId))) return reject(op.opId, "missingUpload");
  const actual = await uploadedSize(ctx, session.user._id, op.storageId);
  if (actual === null) return reject(op.opId, "storageInUse");

  if (actual > row.reservedBytes) {
    await ctx.storage.delete(op.storageId);
    await ctx.db.patch(row._id, { status: "orphan", expiresAt: null, seq: seq.next() });
    session.reservedDelta -= row.reservedBytes;
    return reject(op.opId, "largerThanReserved");
  }

  await ctx.db.patch(row._id, {
    status: "committed",
    storageId: op.storageId,
    bytes: actual,
    expiresAt: null,
    seq: seq.next(),
  });
  session.usedDelta += actual;
  session.reservedDelta -= row.reservedBytes;
  return ok(op.opId);
}

/** Lets a client correct its clock before its stamps get rejected. */
export const serverTime = query({
  args: {},
  handler: async () => Date.now(),
});
