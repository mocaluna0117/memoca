import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { type MutationCtx, mutation, query } from "./_generated/server";
import {
  MAX_PASSKEYS,
  PASSKEY_LABEL_MAX,
  REPLACE_BODY_LIMIT,
  SNAPSHOT_INLINE_LIMIT,
} from "./lib/constants";
import { type WriteOutcome, dropUploads, uploadedSize } from "./lib/files";
import { systemOf } from "./lib/folders";
import { isNewer } from "./lib/hlc";
import { withinLimits } from "./lib/limits";
import { sealedV, stampV } from "./lib/ops";
import { exceedsQuota } from "./lib/quota";
import { type SeqWriter, openSeq } from "./lib/seq";
import { deleteSnapshot, insertSnapshot } from "./lib/snapshots";
import { spend } from "./lib/rateLimits";
import { getUser, requireUser } from "./lib/user";
import { dropVersions } from "./versions";

const wrapV = v.object({ hkdfSalt: v.bytes(), ct: v.bytes(), iv: v.bytes() });

const snapshotV = v.object({
  payload: v.optional(v.bytes()),
  storageId: v.optional(v.id("_storage")),
  size: v.number(),
  iv: v.optional(v.bytes()),
});

/** What a client may see of its vault: ciphertext and salts only. */
function shape(vault: Doc<"vaults">) {
  return {
    argon: vault.argon,
    saltPw: vault.saltPw,
    pwWrap: vault.pwWrap,
    hasRecovery: vault.recWrap !== null,
    recWrap: vault.recWrap,
    passkeys: vault.prfWraps.map((p) => ({
      credentialId: p.credentialId,
      prfInput: p.prfInput,
      hkdfSalt: p.hkdfSalt,
      ct: p.ct,
      iv: p.iv,
      label: p.label,
      createdAt: p.createdAt,
    })),
    version: vault.version,
  };
}

/**
 * The wrapped vault key and its unlock methods.
 *
 * Everything here is ciphertext or a salt. The vault key itself is generated in
 * the browser and never sent, so the server can hand this straight back without
 * being able to open anything.
 *
 * Kept for clients from before `record`; it throws before sign-in.
 */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    return vault ? shape(vault) : null;
  },
});

/**
 * The vault record, safe to keep subscribed from app start.
 *
 * Unlike `status`, it answers before sign-in instead of throwing, and it says
 * which of three states applies. "none" and "signed out" must never be
 * confused: only a confirmed "none" may lead to creating a vault.
 */
export const record = query({
  args: {},
  handler: async (ctx) => {
    const user = await getUser(ctx);
    if (!user) return { state: "signedOut" as const };
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (!vault) return { state: "none" as const };
    return {
      state: "exists" as const,
      record: {
        ...shape(vault),
        recoveryFormat: vault.recoveryFormat ?? null,
        recoveryCheckedAt: vault.recoveryCheckedAt ?? null,
      },
    };
  },
});

/**
 * What every change to the vault's record is held to: its parts no larger
 * than what the app makes (48-byte keys, 12-byte nonces), and a few at a
 * time. The record is read by every page load (users.me, vault.record), and
 * each of these writes it whole: unchecked, one account could write a
 * megabyte a call, as often as it liked.
 */
async function vaultWrite(ctx: MutationCtx, userId: Id<"users">, args: object): Promise<void> {
  if (!withinLimits(args)) {
    throw new ConvexError({ code: "INVALID", message: "金庫の記録が大きすぎます。" });
  }
  await spend(ctx, "vaultWrites", userId);
}

export const setup = mutation({
  args: {
    argon: v.object({ m: v.number(), t: v.number(), p: v.number() }),
    saltPw: v.bytes(),
    pwWrap: sealedV,
    recWrap: wrapV,
    recoveryFormat: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    await vaultWrite(ctx, user._id, args);
    const existing = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (existing) return { status: "already" as const };
    await ctx.db.insert("vaults", {
      userId: user._id,
      argon: args.argon,
      saltPw: args.saltPw,
      pwWrap: args.pwWrap,
      recWrap: args.recWrap,
      prfWraps: [],
      version: 1,
      updatedAt: Date.now(),
      ...(args.recoveryFormat !== undefined ? { recoveryFormat: args.recoveryFormat } : {}),
    });
    return { status: "ok" as const };
  },
});

/**
 * Replaces the password and/or recovery wrapping of the same vault key.
 *
 * Only 48-byte blobs move: the note contents are encrypted under per-note keys
 * wrapped by the vault key, so changing a password never rewrites a document.
 */
export const rewrap = mutation({
  args: {
    argon: v.optional(v.object({ m: v.number(), t: v.number(), p: v.number() })),
    saltPw: v.optional(v.bytes()),
    pwWrap: v.optional(sealedV),
    recWrap: v.optional(wrapV),
    /**
     * The version the client based this on. Two devices changing the password
     * or recovery key at once would otherwise silently keep only the last.
     */
    expectedVersion: v.optional(v.number()),
    recoveryFormat: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    await vaultWrite(ctx, user._id, args);
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (!vault) return { status: "noVault" as const };
    if (args.expectedVersion !== undefined && args.expectedVersion !== vault.version) {
      return { status: "stale" as const, version: vault.version };
    }
    await ctx.db.patch("vaults", vault._id, {
      ...(args.argon ? { argon: args.argon } : {}),
      ...(args.saltPw ? { saltPw: args.saltPw } : {}),
      ...(args.pwWrap ? { pwWrap: args.pwWrap } : {}),
      // A new recovery key has not been confirmed as kept, whatever the old
      // one's state was.
      ...(args.recWrap
        ? {
            recWrap: args.recWrap,
            recoveryFormat: args.recoveryFormat,
            recoveryCheckedAt: undefined,
          }
        : {}),
      version: vault.version + 1,
      updatedAt: Date.now(),
    });
    return { status: "ok" as const, version: vault.version + 1 };
  },
});

/**
 * Records that the person proved they kept the recovery key they were shown.
 *
 * `recWrapIv` names that key's wrapping, which is unique to it. If another
 * device or tab has made a newer key since, the confirmation is refused: it
 * would otherwise mark a key nobody kept as safe.
 */
export const markRecoveryChecked = mutation({
  args: { recWrapIv: v.bytes() },
  handler: async (ctx, { recWrapIv }) => {
    const user = await requireUser(ctx);
    await vaultWrite(ctx, user._id, { recWrapIv });
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (!vault) return { status: "noVault" as const };
    if (!vault.recWrap || !sameBytes(vault.recWrap.iv, recWrapIv)) {
      return { status: "stale" as const };
    }
    await ctx.db.patch("vaults", vault._id, { recoveryCheckedAt: Date.now() });
    return { status: "ok" as const };
  },
});

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  return x.byteLength === y.byteLength && x.every((byte, i) => byte === y[i]);
}

/** Registers a passkey's PRF-derived wrapping of the vault key. */
export const addPasskey = mutation({
  args: {
    credentialId: v.string(),
    prfInput: v.bytes(),
    hkdfSalt: v.bytes(),
    ct: v.bytes(),
    iv: v.bytes(),
    label: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    await vaultWrite(ctx, user._id, args);
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (!vault) return { status: "noVault" as const };
    const others = vault.prfWraps.filter((p) => p.credentialId !== args.credentialId);
    if (others.length >= MAX_PASSKEYS) return { status: "tooMany" as const };
    const prfWraps = [
      ...others,
      { ...args, label: args.label.slice(0, PASSKEY_LABEL_MAX), createdAt: Date.now() },
    ];
    await ctx.db.patch("vaults", vault._id, { prfWraps, updatedAt: Date.now() });
    return { status: "ok" as const };
  },
});

export const removePasskey = mutation({
  args: { credentialId: v.string() },
  handler: async (ctx, { credentialId }) => {
    const user = await requireUser(ctx);
    const vault = await ctx.db
      .query("vaults")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .unique();
    if (!vault) return { status: "noVault" as const };
    await ctx.db.patch(vault._id, {
      prfWraps: vault.prfWraps.filter((p) => p.credentialId !== credentialId),
      updatedAt: Date.now(),
    });
    return { status: "ok" as const };
  },
});

async function replaceBody(
  ctx: MutationCtx,
  userId: Id<"users">,
  noteId: string,
  seq: SeqWriter,
  keyEpoch: number,
  coversThroughSeq: number,
  snapshot: Snapshot,
) {
  // Every update row goes, including the plaintext ones being replaced. This is
  // the step that actually makes the old content unreadable on the server.
  const updates = await ctx.db
    .query("noteUpdates")
    .withIndex("by_note_seq", (q) => q.eq("userId", userId).eq("noteId", noteId))
    .take(REPLACE_BODY_LIMIT);
  for (const row of updates) await ctx.db.delete(row._id);
  // Its earlier versions too: readable ones of a note now locked, or sealed
  // under a key the note no longer has.
  await dropVersions(ctx, userId, noteId);

  const previous = await ctx.db
    .query("noteSnapshots")
    .withIndex("by_user_note", (q) => q.eq("userId", userId).eq("noteId", noteId))
    .unique();
  if (previous) await deleteSnapshot(ctx, previous);

  await insertSnapshot(ctx, {
    userId,
    noteId,
    keyEpoch,
    coversThroughSeq,
    payload: snapshot.payload,
    storageId: snapshot.storageId,
    iv: snapshot.iv,
    size: snapshot.size,
    seq: seq.next(),
    createdAt: Date.now(),
  });
}

/** Whether a lock or unlock could replace every update row in one go. */
async function tooManyUpdates(
  ctx: MutationCtx,
  userId: Id<"users">,
  noteId: string,
): Promise<boolean> {
  const rows = await ctx.db
    .query("noteUpdates")
    .withIndex("by_note_seq", (q) => q.eq("userId", userId).eq("noteId", noteId))
    .take(REPLACE_BODY_LIMIT + 1);
  return rows.length > REPLACE_BODY_LIMIT;
}

/**
 * Why locking now would leave a plaintext file behind, if it would: an upload
 * still under way, or a stored file the lock does not replace.
 */
async function plaintextAttachmentsLeft(
  ctx: MutationCtx,
  userId: Id<"users">,
  noteId: string,
  covered: Set<string>,
  now: number,
): Promise<"uploadPending" | "attachmentsNotCovered" | null> {
  const rows = await ctx.db
    .query("attachments")
    .withIndex("by_user_note", (q) => q.eq("userId", userId).eq("noteId", noteId))
    .take(500);
  for (const row of rows) {
    if (row.locked) continue;
    if (row.status === "reserved" && (row.expiresAt ?? 0) > now) return "uploadPending";
    if (
      row.status === "committed" &&
      row.deletedAt === null &&
      row.storageId !== null &&
      !covered.has(row.attachmentId)
    ) {
      return "attachmentsNotCovered";
    }
  }
  return null;
}

type Snapshot = { payload?: ArrayBuffer; storageId?: Id<"_storage">; size: number; iv?: ArrayBuffer };
type Swap = {
  attachmentId: string;
  storageId: Id<"_storage">;
  bytes: number;
  metaSealed?: { ct: ArrayBuffer; iv: ArrayBuffer };
  wrappedKey?: { ct: ArrayBuffer; iv: ArrayBuffer };
  contentIv?: ArrayBuffer;
  name?: string;
  mime?: string;
};

/**
 * The snapshot and files a lock or unlock puts in place, with their sizes as
 * stored rather than as the client gave them; or why they cannot be taken.
 * A snapshot is either inline or a file, never both nor neither: its size
 * is always what is kept, never the one the client gave. Checked before
 * anything is written.
 */
async function measured<S extends Snapshot | null>(
  ctx: MutationCtx,
  userId: Id<"users">,
  snapshot: S,
  swaps: Swap[],
): Promise<{ snapshot: S; swaps: Swap[] } | "missingUpload" | "badSnapshot"> {
  let sized = snapshot;
  if (snapshot && !snapshot.payload === !snapshot.storageId) return "badSnapshot";
  if (snapshot?.storageId) {
    const size = await uploadedSize(ctx, userId, snapshot.storageId);
    if (size === null) return "missingUpload";
    sized = { ...snapshot, size };
  } else if (snapshot?.payload) {
    sized = { ...snapshot, size: snapshot.payload.byteLength };
  }
  const sizedSwaps: Swap[] = [];
  for (const swap of swaps) {
    const bytes = await uploadedSize(ctx, userId, swap.storageId);
    if (bytes === null) return "missingUpload";
    sizedSwaps.push({ ...swap, bytes });
  }
  return { snapshot: sized, swaps: sizedSwaps };
}

const attachmentSwapV = v.array(
  v.object({
    attachmentId: v.string(),
    storageId: v.id("_storage"),
    bytes: v.number(),
    /** Locking: the plaintext name and type move into `metaSealed`. */
    metaSealed: v.optional(sealedV),
    wrappedKey: v.optional(sealedV),
    contentIv: v.optional(v.bytes()),
    /** Unlocking: the plaintext values come back. */
    name: v.optional(v.string()),
    mime: v.optional(v.string()),
  }),
);

/** The note's own files a swap replaces (swapAttachments): only these are taken. */
const swappable = (row: Doc<"attachments"> | null, noteId: string): row is Doc<"attachments"> =>
  row !== null && row.status === "committed" && row.noteId === noteId;

/**
 * How many bytes {@link swapAttachments} would add, read before anything is
 * written, so a swap past the quota is refused whole (exceedsQuota).
 */
async function swapGrowth(
  ctx: MutationCtx,
  userId: Id<"users">,
  noteId: string,
  swaps: Swap[],
): Promise<number> {
  let delta = 0;
  for (const swap of swaps) {
    const row = await ctx.db
      .query("attachments")
      .withIndex("by_user_attachment", (q) =>
        q.eq("userId", userId).eq("attachmentId", swap.attachmentId),
      )
      .unique();
    if (swappable(row, noteId)) delta += swap.bytes - row.bytes;
  }
  return delta;
}

async function swapAttachments(
  ctx: MutationCtx,
  userId: Id<"users">,
  noteId: string,
  seq: SeqWriter,
  locked: boolean,
  swaps: Swap[],
): Promise<number> {
  let delta = 0;
  for (const swap of swaps) {
    const row = await ctx.db
      .query("attachments")
      .withIndex("by_user_attachment", (q) =>
        q.eq("userId", userId).eq("attachmentId", swap.attachmentId),
      )
      .unique();
    // Only the note's own files: another note's is not this lock's to change.
    if (!swappable(row, noteId)) continue;
    if (row.storageId) await ctx.storage.delete(row.storageId);
    delta += swap.bytes - row.bytes;
    await ctx.db.patch(row._id, {
      storageId: swap.storageId,
      bytes: swap.bytes,
      locked,
      metaSealed: swap.metaSealed,
      wrappedKey: swap.wrappedKey,
      contentIv: swap.contentIv,
      name: locked ? null : (swap.name ?? null),
      mime: locked ? null : (swap.mime ?? null),
      seq: seq.next(),
    });
  }
  return delta;
}

/**
 * Turns a plaintext note into an encrypted one in a single transaction.
 *
 * `coversThroughSeq` must equal the note's newest update, which proves the
 * caller folded every update into the snapshot it is replacing them with. The
 * epoch bump is what makes any in-flight plaintext write from another device
 * fail instead of landing after the lock.
 */
export const lockNote = mutation({
  args: {
    noteId: v.string(),
    keyEpoch: v.number(),
    coversThroughSeq: v.number(),
    wrappedKey: sealedV,
    titleSealed: sealedV,
    snapshot: snapshotV,
    attachments: attachmentSwapV,
    ts: stampV,
    /** Locked by hand, or as part of a folder. Older clients send nothing. */
    origin: v.optional(v.union(v.literal("note"), v.literal("folder"))),
  },
  handler: async (ctx, args): Promise<WriteOutcome> => {
    const user = await requireUser(ctx);
    // Refused, it lets go of what was uploaded for it: an unlock's are the
    // note's body and files in plaintext, not to stay while the note is locked.
    const refuse = async (reason: string) => {
      await dropUploads(ctx, user._id, [args.snapshot.storageId, ...args.attachments.map((a) => a.storageId)]);
      return { status: "rejected" as const, reason };
    };
    await spend(ctx, "noteBytes", user._id, args.snapshot.payload?.byteLength ?? 0);
    if (!withinLimits(args)) return refuse("tooLong");
    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .unique();
    if (!note || note.purged) return refuse("unknownNote");
    if (note.locked) return refuse("alreadyLocked");
    if (args.keyEpoch !== note.keyEpoch + 1) return refuse("epochMismatch");
    if (args.coversThroughSeq !== note.lastUpdateSeq) return refuse("behind");
    // The title sent is the one this device had when it asked. One renamed
    // since, by a newer stamp, would be put back, and the stamp with it, and
    // the device that renamed it would keep its name and never say it again.
    if (isNewer(note.ts.title, args.ts)) return refuse("titleChanged");
    if (!args.snapshot.iv) return refuse("missingIv");
    if (args.snapshot.payload && args.snapshot.payload.byteLength > SNAPSHOT_INLINE_LIMIT) {
      return refuse("snapshotTooLargeInline");
    }
    // Checked before anything is written: a lock that would leave plaintext
    // behind is refused whole, and the client fixes the cause and retries.
    if (await tooManyUpdates(ctx, user._id, args.noteId)) return refuse("compactFirst");
    const leftover = await plaintextAttachmentsLeft(
      ctx,
      user._id,
      args.noteId,
      new Set(args.attachments.map((a) => a.attachmentId)),
      Date.now(),
    );
    if (leftover) return refuse(leftover);
    const sized = await measured(ctx, user._id, args.snapshot, args.attachments);
    if (typeof sized === "string") return refuse(sized);
    const growth = await swapGrowth(ctx, user._id, args.noteId, sized.swaps);
    if (exceedsQuota(user, sized.snapshot.size - note.bodyBytes + growth)) {
      return refuse("quotaExceeded");
    }

    const seq = await openSeq(ctx, user._id);
    await replaceBody(
      ctx,
      user._id,
      args.noteId,
      seq,
      args.keyEpoch,
      args.coversThroughSeq,
      sized.snapshot,
    );
    const attachmentDelta = await swapAttachments(
      ctx,
      user._id,
      args.noteId,
      seq,
      true,
      sized.swaps,
    );

    await ctx.db.patch(note._id, {
      locked: true,
      keyEpoch: args.keyEpoch,
      wrappedKey: args.wrappedKey,
      lockOrigin: args.origin ?? "note",
      unlockProof: undefined,
      title: null,
      titleSealed: args.titleSealed,
      preview: null,
      snapshotSeq: args.coversThroughSeq,
      sinceSnapshot: { count: 0, bytes: 0 },
      bodyBytes: sized.snapshot.size,
      ts: { ...note.ts, lock: args.ts, title: args.ts },
      seq: seq.next(),
      updatedAt: Date.now(),
    });
    await ctx.db.patch(user._id, {
      usedBytes: Math.max(
        0,
        user.usedBytes - note.bodyBytes + sized.snapshot.size + attachmentDelta,
      ),
    });
    await seq.commit();
    return { status: "ok" as const };
  },
});

/** The exact inverse of {@link lockNote}: ciphertext out, plaintext in. */
export const unlockNote = mutation({
  args: {
    noteId: v.string(),
    keyEpoch: v.number(),
    coversThroughSeq: v.number(),
    title: v.string(),
    preview: v.union(v.string(), v.null()),
    snapshot: snapshotV,
    attachments: attachmentSwapV,
    ts: stampV,
    /**
     * The unlock sealed by this device's vault for the note and `keyEpoch`:
     * kept with the note, for the person's other devices to check that the
     * unlock was theirs. The server cannot make one.
     */
    proof: v.optional(sealedV),
  },
  handler: async (ctx, args): Promise<WriteOutcome> => {
    const user = await requireUser(ctx);
    // Refused, it lets go of what was uploaded for it: an unlock's are the
    // note's body and files in plaintext, not to stay while the note is locked.
    const refuse = async (reason: string) => {
      await dropUploads(ctx, user._id, [args.snapshot.storageId, ...args.attachments.map((a) => a.storageId)]);
      return { status: "rejected" as const, reason };
    };
    await spend(ctx, "noteBytes", user._id, args.snapshot.payload?.byteLength ?? 0);
    if (!withinLimits(args)) return refuse("tooLong");
    // A page from before unlock proofs, not loaded again yet: its unlock
    // would be held as unproven by the person's other devices.
    if (!args.proof) return refuse("updateRequired");
    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .unique();
    if (!note || note.purged) return refuse("unknownNote");
    if (!note.locked) return refuse("notLocked");
    if (args.keyEpoch !== note.keyEpoch + 1) return refuse("epochMismatch");
    if (args.coversThroughSeq !== note.lastUpdateSeq) return refuse("behind");
    // The title sent is the one this device had when it asked. One renamed
    // since, by a newer stamp, would be put back, and the stamp with it, and
    // the device that renamed it would keep its name and never say it again.
    if (isNewer(note.ts.title, args.ts)) return refuse("titleChanged");
    if (args.snapshot.iv) return refuse("unexpectedIv");
    if (await tooManyUpdates(ctx, user._id, args.noteId)) return refuse("compactFirst");
    const sized = await measured(ctx, user._id, args.snapshot, args.attachments);
    if (typeof sized === "string") return refuse(sized);
    const growth = await swapGrowth(ctx, user._id, args.noteId, sized.swaps);
    if (exceedsQuota(user, sized.snapshot.size - note.bodyBytes + growth)) {
      return refuse("quotaExceeded");
    }

    const seq = await openSeq(ctx, user._id);
    await replaceBody(
      ctx,
      user._id,
      args.noteId,
      seq,
      args.keyEpoch,
      args.coversThroughSeq,
      sized.snapshot,
    );
    const attachmentDelta = await swapAttachments(
      ctx,
      user._id,
      args.noteId,
      seq,
      false,
      sized.swaps,
    );

    await ctx.db.patch(note._id, {
      locked: false,
      keyEpoch: args.keyEpoch,
      wrappedKey: undefined,
      lockOrigin: undefined,
      unlockProof: args.proof,
      title: args.title,
      titleSealed: undefined,
      preview: args.preview,
      snapshotSeq: args.coversThroughSeq,
      sinceSnapshot: { count: 0, bytes: 0 },
      bodyBytes: sized.snapshot.size,
      ts: { ...note.ts, lock: args.ts, title: args.ts },
      seq: seq.next(),
      updatedAt: Date.now(),
    });
    await ctx.db.patch(user._id, {
      usedBytes: Math.max(
        0,
        user.usedBytes - note.bodyBytes + sized.snapshot.size + attachmentDelta,
      ),
    });
    await seq.commit();
    return { status: "ok" as const };
  },
});

/**
 * Flips a folder's lock flag. The cascade over descendant notes runs on the
 * client, one {@link lockNote} per note, because only the client holds the key.
 *
 * The folder's name is left alone: only the notes inside are encrypted, so
 * locked folders stay recognisable in the tree. Clients from before that
 * change still send a sealed name when locking; it is ignored. When one of
 * them unlocks a folder whose name it sealed earlier, the plaintext name it
 * sends is taken, so the folder gets its name back.
 */
export const setFolderLock = mutation({
  args: {
    folderId: v.string(),
    locked: v.boolean(),
    name: v.optional(v.union(v.string(), v.null())),
    nameSealed: v.optional(sealedV),
    ts: stampV,
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!withinLimits(args)) return { status: "rejected" as const, reason: "tooLong" };
    const folder = await ctx.db
      .query("folders")
      .withIndex("by_user_folder", (q) =>
        q.eq("userId", user._id).eq("folderId", args.folderId),
      )
      .unique();
    if (!folder || folder.purged) return { status: "rejected" as const, reason: "unknownFolder" };
    // Quick notes and shared text land in Inbox; locking it would make every
    // new note wait for the vault. Templates are copied into notes that may
    // not be locked, in plaintext.
    if (args.locked && systemOf(folder) !== null) {
      return { status: "rejected" as const, reason: "systemFolder" };
    }
    // Last writer wins, as for every other field group. An older change
    // arriving late is not an error: it simply lost.
    if (!isNewer(args.ts, folder.ts.lock)) return { status: "ok" as const };

    const restoreName = !args.locked && folder.name === null && typeof args.name === "string";
    const seq = await openSeq(ctx, user._id);
    await ctx.db.patch("folders", folder._id, {
      locked: args.locked,
      ...(restoreName ? { name: args.name, nameSealed: undefined } : {}),
      ts: {
        ...folder.ts,
        lock: args.ts,
        ...(restoreName ? { name: args.ts } : {}),
      },
      seq: seq.next(),
    });
    await seq.commit();
    return { status: "ok" as const };
  },
});

/**
 * Encrypts attachments of a note that is already locked. Earlier versions
 * could leave plaintext files on a locked note; this replaces them.
 */
export const lockAttachments = mutation({
  args: { noteId: v.string(), attachments: attachmentSwapV },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!withinLimits(args)) return { status: "rejected" as const, reason: "tooLong" };
    const note = await ctx.db
      .query("notes")
      .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
      .unique();
    if (!note || note.purged) return { status: "rejected" as const, reason: "unknownNote" };
    if (!note.locked) return { status: "rejected" as const, reason: "notLocked" };
    for (const swap of args.attachments) {
      if (!swap.wrappedKey || !swap.contentIv || !swap.metaSealed) {
        return { status: "rejected" as const, reason: "notEncrypted" };
      }
    }
    // Only this note's own attachments.
    const own = new Set(
      (
        await ctx.db
          .query("attachments")
          .withIndex("by_user_note", (q) => q.eq("userId", user._id).eq("noteId", args.noteId))
          .take(500)
      ).map((a) => a.attachmentId),
    );
    const sized = await measured(
      ctx,
      user._id,
      null,
      args.attachments.filter((a) => own.has(a.attachmentId)),
    );
    if (typeof sized === "string") return { status: "rejected" as const, reason: sized };
    if (exceedsQuota(user, await swapGrowth(ctx, user._id, args.noteId, sized.swaps))) {
      return { status: "rejected" as const, reason: "quotaExceeded" };
    }

    const seq = await openSeq(ctx, user._id);
    const delta = await swapAttachments(ctx, user._id, args.noteId, seq, true, sized.swaps);
    await ctx.db.patch("users", user._id, { usedBytes: Math.max(0, user.usedBytes + delta) });
    await seq.commit();
    return { status: "ok" as const };
  },
});

/** Notes still in plaintext inside a locked folder: an interrupted cascade. */
export const pendingLockCascade = query({
  args: { folderIds: v.array(v.string()) },
  handler: async (ctx, { folderIds }) => {
    const user = await requireUser(ctx);
    const pending: string[] = [];
    for (const folderId of folderIds.slice(0, 64)) {
      // Those not purged only: read past the purged (tombstones), a folder
      // with many of them had the notes after them never found.
      const notes = await ctx.db
        .query("notes")
        .withIndex("by_user_folder_purged", (q) =>
          q.eq("userId", user._id).eq("folderId", folderId).eq("purged", false),
        )
        .take(500);
      for (const note of notes) {
        if (!note.locked && note.deletedAt === null) pending.push(note.noteId);
      }
    }
    return pending;
  },
});
