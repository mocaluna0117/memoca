import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/**
 * A note's snapshot is kept as a header (noteSnapshots: its epoch, how far
 * it covers, its size) and, when small enough to be kept inline, its bytes
 * apart (noteSnapshotPayloads). The headers are what every pull reads, up to
 * hundreds a call, to send their headers only: with the bytes in them, of up
 * to 900 KB each, a call read 15 MB to send a few kilobytes. The bytes are
 * read only to be sent (notes.getBodies). Headers written before this keep
 * their bytes in them, and are read as they are.
 */
export type SnapshotFields = {
  userId: Id<"users">;
  noteId: string;
  keyEpoch: number;
  coversThroughSeq: number;
  payload?: ArrayBuffer;
  storageId?: Id<"_storage">;
  iv?: ArrayBuffer;
  size: number;
  seq: number;
  createdAt: number;
};

export async function insertSnapshot(ctx: MutationCtx, fields: SnapshotFields): Promise<void> {
  const { payload, ...header } = fields;
  const snapshotId = await ctx.db.insert("noteSnapshots", header);
  if (payload) {
    await ctx.db.insert("noteSnapshotPayloads", { userId: fields.userId, snapshotId, payload });
  }
}

/** Deletes a snapshot: its file, its bytes kept apart, and its header. */
export async function deleteSnapshot(ctx: MutationCtx, row: Doc<"noteSnapshots">): Promise<void> {
  if (row.storageId) await ctx.storage.delete(row.storageId);
  const apart = await ctx.db
    .query("noteSnapshotPayloads")
    .withIndex("by_snapshot", (q) => q.eq("snapshotId", row._id))
    .unique();
  if (apart) await ctx.db.delete(apart._id);
  await ctx.db.delete(row._id);
}

/** The bytes of a snapshot kept inline, wherever they are kept; undefined for one in file storage. */
export async function snapshotPayload(
  ctx: QueryCtx,
  row: Doc<"noteSnapshots">,
): Promise<ArrayBuffer | undefined> {
  if (row.payload) return row.payload;
  const apart = await ctx.db
    .query("noteSnapshotPayloads")
    .withIndex("by_snapshot", (q) => q.eq("snapshotId", row._id))
    .unique();
  return apart?.payload;
}
