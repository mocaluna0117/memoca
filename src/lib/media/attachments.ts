"use client";

import type { ConvexReactClient } from "convex/react";
import { uuidv7 } from "uuidv7";
import { api } from "@convex/_generated/api";
import { sha256Hex, toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { open, seal } from "@/lib/crypto/primitives";
import { VaultLockedError, vault } from "@/lib/crypto/vault";
import { type PendingUpload, db, getMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import type { Attachment } from "@/lib/types";
import { enqueue } from "@/lib/sync/outbox";
import { copiedBlob } from "./blob-copy";
import { type PreparedImage, UnsupportedImageError, categoryOf, prepareImage } from "./compress";
import { purgeMediaCache } from "./media-cache";
import { shownType } from "./shown-type";

import { refFor } from "./ref";
import { sealedFileOwners } from "@/lib/vault/sealed-record";
import { sealingSince } from "@/lib/sync/sealing-hold";

export { REF_PREFIX, idFromRef, refFor } from "./ref";

const BLOB_CACHE_BYTES = 200 * 1024 * 1024;
const objectUrls = new Map<string, string>();
/** Bumped when the vault closes, so a decryption still running is dropped. */
let generation = 0;
let watching = false;

/** Whether a file read from the device is still there: WebKit may have lost it (see {@link inMemory}). */
async function readable(blob: Blob): Promise<boolean> {
  try {
    await blob.slice(0, 1).arrayBuffer();
    return true;
  } catch (error) {
    return !(
      error instanceof DOMException &&
      (error.name === "NotFoundError" || error.name === "NotReadableError")
    );
  }
}

/** A file read from the device, as a copy in memory where it can be read (see {@link inMemory}). */
const copied = copiedBlob;

/**
 * Changes a waiting upload's fields, its file written again as a copy (see
 * {@link inMemory}): written with the blob it was read as, it could be lost
 * before it is sent, with no copy anywhere else.
 */
export async function updatePending(
  attachmentId: string,
  changes: Partial<Omit<PendingUpload, "attachmentId" | "blob">>,
): Promise<void> {
  const database = db();
  const row = await database.pendingUploads.get(attachmentId);
  if (!row) return;
  await database.pendingUploads.put({ ...row, ...changes, blob: await copied(row.blob) });
}

/** A URL for a file of this tab's, of a type safe to open (see {@link shownType}). */
function urlFor(blob: Blob, type = blob.type): string {
  const safe = shownType(type);
  return URL.createObjectURL(safe === blob.type ? blob : new Blob([blob], { type: safe }));
}

/** How long to wait for a file from the server before calling it unreachable. */
const DOWNLOAD_TIMEOUT_MS = 20_000;

/**
 * A file the server would not take for its size: `tooLarge` over the limit
 * for one file of its `kind` (`limit`, when known), else over what the
 * account has left.
 */
export class QuotaError extends Error {
  constructor(
    message: string,
    readonly limit?: number,
    readonly kind?: "image" | "video" | "other",
  ) {
    super(message);
    this.name = "QuotaError";
  }
}

/** A file of a type the server does not take in an ordinary note, such as a Word file. */
export class UnsupportedFileError extends Error {
  constructor(readonly type: string) {
    super(`unsupported file: ${type}`);
    this.name = "UnsupportedFileError";
  }
}

/**
 * The types, other than images, the server takes in an ordinary note: videos,
 * PDFs, and a file of no known type. A locked note's file goes up encrypted,
 * with no type the server can see, so it takes any.
 */
export const UPLOADABLE_FILE_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "application/pdf",
  "application/octet-stream",
] as const;

/** A file this device cannot get at: `offline` when it needs a network there is not. */
export class AttachmentUnavailableError extends Error {
  constructor(readonly reason: "offline" | "missing") {
    super(reason);
    this.name = "AttachmentUnavailableError";
  }
}

/** The account figures the server checks a reservation against, as `users.me` reports them. */
export type Allowance = {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  limits?: { maxImageBytes: number; maxVideoBytes?: number };
};

/**
 * Whether the server will accept a file of this size and kind: under the
 * limit for one file (images have their own; videos and anything else share
 * the other), and within what the account has left.
 *
 * Asked before staging, because a refusal later, in {@link flushUploads},
 * happens in the background with nobody to tell, and leaves the block
 * pointing at a file that is gone. `queued` is what this device is still to
 * send (see {@link queuedBytes}): the server's figures do not know about it,
 * and offline they never catch up.
 */
export function fitsAllowance(
  me: Allowance,
  bytes: number,
  queued = 0,
  category: "image" | "video" | "other" = "image",
): boolean {
  const cap = fileLimit(me, category);
  if (cap !== undefined && bytes > cap) return false;
  return me.usedBytes + me.reservedBytes + queued + bytes <= me.quotaBytes;
}

/** The limit for one file of this kind, when the account figures say. */
export function fileLimit(me: Allowance, category: "image" | "video" | "other"): number | undefined {
  return category === "image" ? me.limits?.maxImageBytes : me.limits?.maxVideoBytes;
}

/**
 * Gets a file ready to add to a note, before anything is staged: an image
 * compressed (made smaller again if it is over the limit for one image), and
 * then the result checked against the account's figures when they are known.
 * Throws, so the person hears of it now rather than never:
 * {@link UnsupportedImageError} for an image this browser cannot read and the
 * server would not take, {@link UnsupportedFileError} for any other file of a
 * type the server does not take, and {@link QuotaError} for one that would not
 * fit. A `locked` note takes files of any type, as they are when they cannot
 * be converted: they go up encrypted, and the server does not look inside.
 */
export async function prepareUpload(
  file: File,
  me: Allowance | null | undefined,
  opts: { locked?: boolean } = {},
): Promise<PreparedImage> {
  const asIs: PreparedImage = {
    blob: file,
    mime: file.type || "application/octet-stream",
    width: 0,
    height: 0,
  };
  // A HEIC photo may arrive with no type at all.
  const image = categoryOf(file.type) === "image" || /\.(heic|heif)$/i.test(file.name);
  let prepared = asIs;
  if (image) {
    try {
      prepared = await prepareImage(file, { maxBytes: me ? fileLimit(me, "image") : undefined });
    } catch (error) {
      if (!(error instanceof UnsupportedImageError) || !opts.locked) throw error;
    }
  } else if (!opts.locked && !(UPLOADABLE_FILE_TYPES as readonly string[]).includes(asIs.mime)) {
    throw new UnsupportedFileError(asIs.mime);
  }
  if (me) {
    const category = categoryOf(prepared.mime);
    if (!fitsAllowance(me, prepared.blob.size, await queuedBytes(), category)) {
      const limit = fileLimit(me, category);
      throw limit !== undefined && prepared.blob.size > limit
        ? new QuotaError("tooLarge", limit, category)
        : new QuotaError("quotaExceeded");
    }
  }
  return prepared;
}

/**
 * The size of every file waiting in this device's upload queue that the
 * server does not count yet: once it has reserved room for one, its own
 * figures do, and counting it here too would turn away files that fit.
 */
export async function queuedBytes(): Promise<number> {
  const waiting = await db().pendingUploads.toArray();
  return waiting.reduce((sum, row) => (row.reserved ? sum : sum + row.blob.size), 0);
}

/**
 * A locked file's name and type, sealed with it where the server cannot read
 * them: read with the vault open, null with it closed or for a file sealed
 * without them.
 */
export async function sealedMeta(row: Attachment): Promise<{ name: string; mime: string } | null> {
  if (!row.wrappedKey || !row.metaSealed || !vault.isUnlocked) return null;
  const key = await vault.attachmentKey(row.attachmentId, row.wrappedKey);
  const raw = await open(
    key,
    new Uint8Array(row.metaSealed.ct),
    new Uint8Array(row.metaSealed.iv),
    ctx.attachmentMeta(row.attachmentId),
  );
  return JSON.parse(new TextDecoder().decode(raw)) as { name: string; mime: string };
}

/**
 * Whether a file is kept encrypted: it is marked locked, or it belongs to a
 * locked note that has yet to encrypt it. A copy of it may only go where it
 * will be encrypted as well.
 */
export async function isLockedFile(attachmentId: string): Promise<boolean> {
  const database = db();
  const row = await database.attachments.get(attachmentId);
  if (!row) return false;
  return row.locked || (await database.notes.get(row.noteId))?.locked === true;
}

/**
 * Accepts a file straight away and uploads it in the background.
 *
 * The blob is written to the device first and the editor gets a reference it
 * can render immediately, so dropping a photo works with no connection at all.
 * {@link flushUploads} sends whatever is waiting once there is a network.
 *
 * `prepared` is an image that has already been encoded, such as a crop, so it
 * is not compressed a second time.
 */
export async function stageUpload(opts: {
  noteId: string;
  file: File;
  locked?: boolean;
  prepared?: PreparedImage;
  /** Set when this is a note's own copy of another note's file. */
  copyOf?: string;
  /** Not to be sent until the note is locked: a copy made for its lock. */
  heldForLock?: boolean;
  /**
   * Set when the caller writes the file in a locked note's sealed record
   * itself, in the edit that points the note at it (a copy, a converted
   * image): not written here, nor the vault kept open for it.
   */
  recordedByCaller?: boolean;
  /** The file's id, chosen and kept by the caller first: staged again under it, the same file. */
  attachmentId?: string;
}): Promise<string> {
  watchVault();
  if (opts.recordedByCaller) return stageHeld(opts);
  // A locked note's file is written in its sealed record as it is staged:
  // the vault is kept open until then (see recordOwnFile), and not for
  // another note's file.
  const release = vault.hold();
  try {
    if ((await db().notes.get(opts.noteId))?.locked !== true) release();
    return await stageHeld(opts);
  } finally {
    release();
  }
}

async function stageHeld(opts: Parameters<typeof stageUpload>[0]): Promise<string> {
  const attachmentId = opts.attachmentId ?? uuidv7();
  const category = categoryOf(opts.prepared?.mime ?? opts.file.type);

  const prepared =
    opts.prepared ??
    (category === "image"
      ? await prepareImage(opts.file)
      : {
          blob: opts.file,
          mime: opts.file.type || "application/octet-stream",
          width: 0,
          height: 0,
        });

  const database = db();
  // Read now, not when the editor was set up: the note may have been locked
  // since, and a locked note's file is marked as one from the start.
  const noteLocked = (await database.notes.get(opts.noteId))?.locked === true;
  const locked = opts.locked === true || noteLocked;
  await database.pendingUploads.put({
    attachmentId,
    noteId: opts.noteId,
    blob: prepared.blob,
    mime: prepared.mime,
    name: opts.file.name,
    width: prepared.width || null,
    height: prepared.height || null,
    category,
    locked,
    ...(opts.copyOf ? { copyOf: opts.copyOf } : {}),
    ...(opts.heldForLock ? { heldForLock: true } : {}),
    createdAt: Date.now(),
  });

  // A local row so the note list and the editor can see it before it uploads.
  await database.attachments.put({
    attachmentId,
    noteId: opts.noteId,
    status: "reserved",
    bytes: prepared.blob.size,
    mime: prepared.mime,
    name: opts.file.name,
    locked,
    width: prepared.width || null,
    height: prepared.height || null,
    deletedAt: null,
    seq: 0,
  });

  // A locked note's own, in its sealed record, before the note can point at
  // it: shown and taken for the note's only as sealed, wherever its row says
  // it is (see vault/sealed-record).
  if (noteLocked && !opts.recordedByCaller) {
    // Locked since this was asked for, maybe: kept open until then too.
    const release = vault.hold();
    try {
      const { recordOwnFile } = await import("@/lib/vault/record-writes");
      await recordOwnFile(opts.noteId, attachmentId);
    } finally {
      release();
    }
  }

  objectUrls.set(attachmentId, urlFor(prepared.blob));
  return refFor(attachmentId);
}

/** Whether a locked note's sealed record, as read here, says the file is its own. */
async function ownedByLocked(attachmentId: string): Promise<boolean> {
  const owners = sealedFileOwners(attachmentId);
  if (owners.length === 0) return false;
  const notes = await db().notes.bulkGet(owners);
  // Gone from here since, its files with it: what the server says of them
  // now is no note's word.
  return notes.some((note) => note === undefined || note.locked === true);
}

/** How long a file a locked note shows waits for every locked note's record to be read. */
const INDEX_WAIT_MS = 120_000;
const INDEX_RETRY_MS = 5_000;

/**
 * Who a file is asked for: a locked note, to wait for every locked note's
 * record ("wait") or not ("now"); a note that is not locked ("no"). Not
 * said: as a locked note open here that shows it, if any, "now".
 */
export type ForLocked = "wait" | "now" | "no";

/**
 * A file not to be taken from the row here: one that is not sealed, nor on
 * its way up from here, where a locked note's sealed record says it is its
 * own. Such a row may be the server's, with whatever bytes it likes, said to
 * be any note's: not shown, nor read for a copy.
 *
 * For a locked note ({@link ForLocked}), a plain row is taken only once
 * every locked note's record here has been read (vault/record-writes
 * indexSealedFiles): it may be another locked note's file.
 */
async function notAsSealed(attachmentId: string, forLocked?: ForLocked): Promise<boolean> {
  const database = db();
  if (await database.pendingUploads.get(attachmentId)) return false;
  if ((await database.attachments.get(attachmentId))?.locked) return false;
  if (await ownedByLocked(attachmentId)) return true;
  if (forLocked === "no") return false;
  const { openLockedNoteShows } = await import("@/lib/sync/docs");
  const wanted = forLocked ?? ((await openLockedNoteShows(attachmentId)) ? "now" : undefined);
  if (!wanted) return false;
  const { indexSealedFiles } = await import("@/lib/vault/record-writes");
  const until = Date.now() + INDEX_WAIT_MS;
  while (!vault.isUnlocked || !(await indexSealedFiles())) {
    if (wanted === "now" || !vault.isUnlocked || Date.now() > until) return true;
    await new Promise((resolve) => setTimeout(resolve, INDEX_RETRY_MS));
  }
  return ownedByLocked(attachmentId);
}

/** A file waiting to go up that will be encrypted when it does. */
async function isProtectedUpload(waiting: { locked: boolean; noteId: string }): Promise<boolean> {
  return waiting.locked || (await db().notes.get(waiting.noteId))?.locked === true;
}

/** A file to show only while the vault is open: locked, or to go up encrypted. */
async function needsVault(attachmentId: string): Promise<boolean> {
  const waiting = await db().pendingUploads.get(attachmentId);
  if (waiting && (await isProtectedUpload(waiting))) return true;
  return isLockedFile(attachmentId);
}

/**
 * Takes back a file staged a moment ago that turned out not to be needed,
 * before anything refers to it.
 */
export async function discardStaged(attachmentId: string): Promise<void> {
  const database = db();
  await database.pendingUploads.delete(attachmentId);
  const row = await database.attachments.get(attachmentId);
  if (row?.status === "reserved") await database.attachments.delete(attachmentId);
  const url = objectUrls.get(attachmentId);
  if (url) URL.revokeObjectURL(url);
  objectUrls.delete(attachmentId);
}

/**
 * Sends everything waiting in the upload queue.
 *
 * Reserving quota before the bytes move is what stops two uploads from each
 * passing a check and together exceeding the allowance; the server replaces the
 * reservation with the real measured size at commit time.
 */
/**
 * How long a file's upload may take, by its size: as on a slow network
 * (about 20 KB a second), and a while more. Up to 40 minutes, which the
 * largest file there may be (30 MB) needs at that speed (at 10, it never
 * went up on a network slower than 50 KB a second, tried again for ever),
 * and within the hour the server keeps its reservation.
 */
export function uploadTimeoutMs(bytes: number): number {
  return Math.min(30_000 + (bytes / 20_000) * 1000, 40 * 60_000);
}

/** How long a file waits after a try that could not get it up: twice as long each time, from 10 seconds to 5 minutes. */
const uploadWaitMs = (failures: number) => Math.min(10_000 * 2 ** (failures - 1), 5 * 60_000);

/**
 * A try that could not get a file up: tried again after a wait, longer
 * each time. Offline, or no one to the server (its sign-in lapsed), no
 * wait is added: it goes as soon as either is back.
 */
async function couldNotSend(item: PendingUpload, error: unknown): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("UNAUTHENTICATED")) return;
  const failures = (item.failures ?? 0) + 1;
  await updatePending(item.attachmentId, { failures, retryAt: Date.now() + uploadWaitMs(failures) });
}

/** Files waiting to be tried again after a try that could not get them up: how many. */
export async function uploadsWaiting(): Promise<number> {
  return db()
    .pendingUploads.filter((item) => !item.storageId && (item.failures ?? 0) > 0)
    .count();
}

export async function flushUploads(client: ConvexReactClient): Promise<void> {
  const database = db();
  const pending = await database.pendingUploads.toArray();

  for (const item of pending) {
    // Waiting after a try that could not get it up: the others go meanwhile.
    if (item.retryAt && item.retryAt > Date.now() && !item.storageId) continue;
    try {
      if (item.storageId && item.commitOpId) {
        // Up already: waits for the server to take its commit. The commit
        // gone from the queue (the app closed between the two), queued again.
        if (!(await database.outbox.get(item.commitOpId))) {
          await enqueue({
            opId: item.commitOpId,
            kind: "attachment.commit",
            entityId: item.attachmentId,
            payload: {
              kind: "attachment.commit",
              attachmentId: item.attachmentId,
              storageId: item.storageId,
            },
          });
        }
        continue;
      }
      let body: Blob = item.blob;
      let wrappedKey: { ct: ArrayBuffer; iv: ArrayBuffer } | undefined;
      let contentIv: ArrayBuffer | undefined;
      let metaSealed: { ct: ArrayBuffer; iv: ArrayBuffer } | undefined;
      // Read again now: the note may have been locked since the file was
      // added, and a locked note's file must go up encrypted.
      const note = await database.notes.get(item.noteId);
      // A copy made for a lock waits for it: sent once the note is locked,
      // taken back if the lock does not go through.
      if (item.heldForLock && note?.locked !== true) continue;
      // Being locked here this moment: waits, to go up as the lock leaves
      // the note (encrypted, if it goes through).
      if (note && !note.locked && (await sealingSince(item.noteId)) !== undefined) continue;
      if (!note) {
        // A quick note tab put into another elsewhere and deleted for good,
        // what this device wrote in it kept: the file goes up as the tab
        // made of that (lib/quick/rescue), and waits for it.
        const { rescueKey } = await import("@/lib/quick/rescue-stash");
        if ((await getMeta(rescueKey(item.noteId), null)) !== null) continue;
      }
      const locked = item.locked || note?.locked === true;

      if (locked) {
        if (!vault.isUnlocked) continue; // Retried after the vault opens.
        const key = await vault.createAttachmentKey(item.attachmentId);
        const plain = new Uint8Array(await item.blob.arrayBuffer());
        const sealed = await seal(key.key, plain, ctx.attachmentBody(item.attachmentId));
        const meta = await seal(
          key.key,
          // The note it is sealed as, which only the vault can read (see vault/actions unlockOnce).
          new TextEncoder().encode(
            JSON.stringify({ name: item.name, mime: item.mime, noteId: item.noteId }),
          ),
          ctx.attachmentMeta(item.attachmentId),
        );
        body = new Blob([toArrayBuffer(sealed.ct)], { type: "application/octet-stream" });
        wrappedKey = key.wrapped;
        contentIv = toArrayBuffer(sealed.iv);
        metaSealed = { ct: toArrayBuffer(meta.ct), iv: toArrayBuffer(meta.iv) };
      }

      const reservation = await client.mutation(api.attachments.reserve, {
        attachmentId: item.attachmentId,
        noteId: item.noteId,
        bytes: body.size,
        mime: locked ? null : item.mime,
        name: locked ? null : item.name,
        width: item.width,
        height: item.height,
        locked,
        category: item.category,
        ...(wrappedKey ? { wrappedKey } : {}),
        ...(contentIv ? { contentIv } : {}),
        ...(metaSealed ? { metaSealed } : {}),
        // Of the very blob sent below: the server takes the file only from
        // the account that said it would upload it (convex/lib/files).
        sha256: await sha256Hex(body),
        // It keeps a quick note tab's files as the tab is deleted for good,
        // put into another (lib/quick/rescue): not held back, as older
        // clients are (convex/sync heldForOlder).
        mergeAware: true,
      });

      if (reservation.status === "already") {
        await database.pendingUploads.delete(item.attachmentId);
        continue;
      }
      if (reservation.status === "rejected" && reservation.reason === "lockMismatch") {
        // The server knows the note is locked before this device does. Keep
        // the file, and send it encrypted on the next pass.
        await updatePending(item.attachmentId, { locked: true });
        continue;
      }
      if (reservation.status === "rejected" && reservation.reason === "unknownNote" && note && !note.purged) {
        // A note made here that has not reached the server yet: files go up
        // before the notes they belong to, so this one waits for its note.
        continue;
      }
      if (reservation.status === "rejected" && reservation.reason === "unknownNote" && !note) {
        // Its note deleted for good, here too: nothing to send it for, and
        // nothing to tell (a quick note tab's, kept as a tab of its own,
        // waits above, and does not get here).
        await discardStaged(item.attachmentId);
        continue;
      }
      if (reservation.status === "ok" && reservation.uploadUrl && !item.reserved) {
        // Counted by the server from now on.
        await updatePending(item.attachmentId, { reserved: true });
      }
      if (reservation.status === "rejected" || !reservation.uploadUrl) {
        // A note's copy of another note's file: the note is to show the
        // original again rather than a file that will never exist. Written
        // down before the copy's rows go, for whatever still shows it later:
        // an edit not saved yet, another tab, or a note that needs the vault.
        const copies = item.copyOf ? await import("./relock-copies") : null;
        if (copies) {
          await copies.recordRefusedCopy(item.attachmentId, {
            noteId: item.noteId,
            originalId: item.copyOf!,
            reason: reservation.reason ?? "rejected",
          });
        }
        await database.pendingUploads.delete(item.attachmentId);
        await database.attachments.delete(item.attachmentId);
        if (copies) await copies.restoreOriginal(item.noteId, item.attachmentId, item.copyOf!).catch(() => {});
        throw new QuotaError(reservation.reason ?? "rejected");
      }

      // Given up after a while: one that never answered (a network too
      // slow for it) held up every file after it, and the pass with them.
      const slow = new AbortController();
      const timer = setTimeout(() => slow.abort(), uploadTimeoutMs(body.size));
      let response: Response;
      try {
        response = await fetch(reservation.uploadUrl, {
          method: "POST",
          headers: { "Content-Type": body.type || "application/octet-stream" },
          body,
          signal: slow.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      // Not taken (storage refused it, say): tried again with the next
      // pass. Taken as if it were, a commit with no file behind it would be
      // queued, which the server throws out, and the file with it.
      if (!response.ok) throw new Error(`upload refused: ${response.status}`);
      const { storageId } = (await response.json()) as { storageId?: unknown };
      if (typeof storageId !== "string") throw new Error("upload answered without a file");

      // The commit goes through the outbox so a lost response replays safely.
      // Queued, and the row marked as up, together: the row stays (its file
      // with it) until the server has taken the commit (commitAccepted), or
      // let it go, when the file goes up again (uploadAgain). A copy of the
      // file, not the blob the row was read as (see inMemory), read before
      // the transaction, which a read of the file would end.
      const commitOpId = uuidv7();
      const blob = await copied(item.blob);
      await database.transaction("rw", [database.pendingUploads, database.outbox], async () => {
        await enqueue({
          opId: commitOpId,
          kind: "attachment.commit",
          entityId: item.attachmentId,
          payload: {
            kind: "attachment.commit",
            attachmentId: item.attachmentId,
            storageId,
          },
        });
        await database.pendingUploads.put({
          ...item,
          blob,
          reserved: true,
          storageId,
          uploadedAt: Date.now(),
          commitOpId,
          failures: undefined,
          retryAt: undefined,
        });
      });
    } catch (error) {
      if (error instanceof QuotaError) throw error;
      // Anything else (offline, a network too slow, a server busy): this one
      // tried again after a wait, the others now.
      await couldNotSend(item, error).catch(() => undefined);
      continue;
    }
  }

  await trimBlobCache();
}

/**
 * The server has taken a file's commit: the file is its own now. The row
 * that waited with the file goes; a plain file's copy is kept on the device,
 * to show without fetching it again. Only plain files: a locked note's must
 * not sit on the device in plaintext.
 */
export async function commitAccepted(attachmentId: string): Promise<void> {
  const database = db();
  const row = await database.pendingUploads.get(attachmentId);
  if (!row) return;
  const locked = row.locked || (await database.notes.get(row.noteId))?.locked === true;
  if (!locked) {
    await database.blobs.put({
      attachmentId,
      blob: await copied(row.blob),
      bytes: row.blob.size,
      lastUsed: Date.now(),
    });
  }
  await database.pendingUploads.delete(attachmentId);
  await trimBlobCache();
}

/**
 * The server would not take a file's commit (its reservation run out, the
 * file not found under the id, larger than reserved): sent up again from
 * the start, by the next pass, from the copy the row kept.
 */
export async function uploadAgain(attachmentId: string): Promise<void> {
  const database = db();
  const row = await database.pendingUploads.get(attachmentId);
  if (!row) return;
  const again: PendingUpload = { ...row, reserved: false, blob: await copied(row.blob) };
  delete again.storageId;
  delete again.uploadedAt;
  delete again.commitOpId;
  await database.transaction("rw", [database.pendingUploads, database.outbox], async () => {
    // Its commit, if still queued: a new one is queued once it is up again.
    if (row.commitOpId) await database.outbox.delete(row.commitOpId);
    await database.pendingUploads.put(again);
  });
}

/** The server does not know the file at all (its note purged): nothing to send again. */
export async function discardUploaded(attachmentId: string): Promise<void> {
  await db().pendingUploads.delete(attachmentId);
}

async function trimBlobCache(): Promise<void> {
  const database = db();
  const rows = await database.blobs.orderBy("lastUsed").toArray();
  let total = rows.reduce((sum, row) => sum + row.bytes, 0);
  for (const row of rows) {
    if (total <= BLOB_CACHE_BYTES) break;
    await database.blobs.delete(row.attachmentId);
    total -= row.bytes;
  }
}

/** Files being looked up, shared by everyone who asks for one meanwhile. */
/** What a lookup found: a URL, and for the server's URL of a plain row, the note the row was for. */
type Found = { url: string; plainOf?: string } | null;

const resolving = new Map<string, Promise<Found>>();

/**
 * Turns a `memoca://` reference into something an `<img>` or `<video>` can use.
 *
 * Locked attachments are downloaded and decrypted here, so their plaintext
 * exists only as a blob URL inside this tab. One file is looked up once at a
 * time: two lookups at once (the same image twice in a note, or the editor
 * drawing it again) would each make a URL, of which only the last is kept,
 * and the other would outlive the vault's close.
 */
export async function resolveAttachment(
  client: ConvexReactClient,
  attachmentId: string,
  { forLocked }: { forLocked?: ForLocked } = {},
): Promise<string | null> {
  watchVault();
  // Asked as the caller's kind of note, each for itself: what one may be
  // shown, another may not.
  if (await notAsSealed(attachmentId, forLocked)) return null;
  let lookup = resolving.get(attachmentId);
  if (!lookup) {
    const started = lookUp(client, attachmentId).finally(() => {
      if (resolving.get(attachmentId) === started) resolving.delete(attachmentId);
    });
    resolving.set(attachmentId, started);
    lookup = started;
  }
  const found = await lookup;
  if (!found) return null;
  if (found.plainOf !== undefined) {
    // The server's URL for a plain row, the lookup shared with whoever asked
    // meanwhile: asked again for this caller's kind of note, of the row as
    // it is now (it may have been another meanwhile, and back).
    const now = await db().attachments.get(attachmentId);
    if (!now || now.locked || now.noteId !== found.plainOf) return null;
    if (await notAsSealed(attachmentId, forLocked === "wait" ? "now" : forLocked)) return null;
  }
  return found.url;
}

async function lookUp(client: ConvexReactClient, attachmentId: string): Promise<Found> {
  const cached = objectUrls.get(attachmentId);
  if (cached) {
    // A locked file's URL is handed out only while the vault is open. Closing
    // it revokes them all, so one still here was made as it closed, or is for
    // a file locked since: it goes, and the file is looked up as it is now.
    if (vault.isUnlocked || !(await needsVault(attachmentId))) return { url: cached };
    URL.revokeObjectURL(cached);
    objectUrls.delete(attachmentId);
  }

  const database = db();
  const row0 = await database.attachments.get(attachmentId);
  const local = await database.blobs.get(attachmentId);
  if (local && row0?.locked) {
    // A plaintext copy of a locked file, left by an earlier version.
    await database.blobs.delete(attachmentId);
  } else if (local && (await readable(local.blob))) {
    // Not written again to note its use, which would lose it (see inMemory):
    // the cache goes oldest kept first.
    const url = urlFor(local.blob);
    objectUrls.set(attachmentId, url);
    return { url };
  } else if (local) {
    // Lost on the device (see inMemory): from the server, which has it.
    await database.blobs.delete(attachmentId);
  }

  const waiting = await database.pendingUploads.get(attachmentId);
  if (waiting) {
    // Waiting to go up is the only time a locked file is here in plaintext;
    // it is shown only while the vault is open, as it would be once sent.
    if (!vault.isUnlocked && (await isProtectedUpload(waiting))) return null;
    // A copy: the row is written again as it goes up (see inMemory).
    const url = urlFor(await copied(waiting.blob));
    objectUrls.set(attachmentId, url);
    return { url };
  }

  const row = await database.attachments.get(attachmentId);
  if (!row || row.status !== "committed") return null;
  // A locked note's files are encrypted: one said to be plaintext is not
  // shown, from whatever note shows it. Its note was locked elsewhere and its
  // row has not reached this device yet (shown once it has), or the row is
  // not what was stored.
  if (!row.locked) {
    const note = await database.notes.get(row.noteId);
    if (note?.locked) return null;
    // Nor from a locked note deleted here (vault/unlock-proof lockMarks).
    if (!note && (await getMeta<Record<string, number>>(META.lockMarks, {}))[row.noteId] !== undefined) {
      return null;
    }
  }

  const urls = await client.query(api.attachments.urls, { attachmentIds: [attachmentId] });
  const remote = urls[attachmentId];
  if (!remote) return null;
  // The row changed while the server was asked (said to be sealed now, or
  // another note's): what was asked for is not what it is. Not shown: the
  // lookup was shared by whoever asked meanwhile, each having checked it as
  // it is now.
  const now = await database.attachments.get(attachmentId);
  if (!now || now.locked !== row.locked || now.noteId !== row.noteId) return null;

  if (!row.locked) {
    // Plain files are served straight from storage and cached by the service
    // worker; no need to hold a copy in memory.
    return { url: remote, plainOf: row.noteId };
  }
  if (!row.wrappedKey || !row.contentIv || !vault.isUnlocked) return null;

  const started = generation;
  const key = await vault.attachmentKey(attachmentId, row.wrappedKey);
  const cipher = new Uint8Array(await (await fetch(remote)).arrayBuffer());
  const plain = await open(
    key,
    cipher,
    new Uint8Array(row.contentIv),
    ctx.attachmentBody(attachmentId),
  );

  let mime = "application/octet-stream";
  if (row.metaSealed) {
    const raw = await open(
      key,
      new Uint8Array(row.metaSealed.ct),
      new Uint8Array(row.metaSealed.iv),
      ctx.attachmentMeta(attachmentId),
    );
    mime = (JSON.parse(new TextDecoder().decode(raw)) as { mime: string }).mime;
  }

  // The vault closed while the file was on its way: what it would have shown
  // goes with it, rather than outliving the close as a URL.
  if (generation !== started || !vault.isUnlocked) return null;
  const url = urlFor(new Blob([toArrayBuffer(plain)], { type: mime }));
  objectUrls.set(attachmentId, url);
  return { url };
}

/**
 * The bytes of an attachment, for work such as trimming an image.
 *
 * Looks on the device first: a file still waiting to upload, then the cache
 * of plain files. A locked file's plaintext is never in that cache, so it
 * comes from this tab's decrypted copy, or is downloaded and decrypted again.
 * Anything that needs the server and cannot reach it in time is reported as
 * `offline`, rather than left waiting for a connection that may not come.
 */
export async function loadAttachmentBlob(
  client: ConvexReactClient,
  attachmentId: string,
  { forLocked }: { forLocked?: ForLocked } = {},
): Promise<Blob> {
  if (await notAsSealed(attachmentId, forLocked)) throw new AttachmentUnavailableError("missing");
  const database = db();
  const waiting = await database.pendingUploads.get(attachmentId);
  if (waiting) {
    if (!vault.isUnlocked && (await isProtectedUpload(waiting))) throw new VaultLockedError();
    // A copy: the row is written again as it goes up (see inMemory).
    return copied(waiting.blob);
  }

  const row = await database.attachments.get(attachmentId);
  if (!row?.locked) {
    const local = await database.blobs.get(attachmentId);
    // A copy, to be kept elsewhere (a crop, a copy for another note) as one.
    if (local && (await readable(local.blob))) return copied(local.blob);
    // Lost on the device (see inMemory): from the server, which has it.
    if (local) await database.blobs.delete(attachmentId);
  }

  if (!objectUrls.has(attachmentId) && !navigator.onLine) {
    throw new AttachmentUnavailableError("offline");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AttachmentUnavailableError("offline")),
      DOWNLOAD_TIMEOUT_MS,
    );
  });
  const download = async () => {
    // Asked again as the same kind of note: the row may have changed since.
    const url = await resolveAttachment(client, attachmentId, { forLocked });
    if (!url) throw new AttachmentUnavailableError("missing");
    const response = await fetch(url).catch(() => {
      throw new AttachmentUnavailableError(navigator.onLine ? "missing" : "offline");
    });
    if (!response.ok) throw new AttachmentUnavailableError("missing");
    return response.blob();
  };
  try {
    return await Promise.race([download(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deletes plaintext copies of locked notes' files from the device cache.
 * Earlier versions kept them after locking; needs no vault.
 */
export async function purgeLockedBlobs(noteIds?: string[]): Promise<number> {
  const database = db();
  const lockedNotes = new Set(
    noteIds ?? (await database.notes.filter((n) => n.locked).primaryKeys()).map(String),
  );
  const cached = new Set((await database.blobs.toCollection().primaryKeys()).map(String));
  const doomed = (await database.attachments.toArray())
    .filter((a) => cached.has(a.attachmentId) && (a.locked || lockedNotes.has(a.noteId)))
    .map((a) => a.attachmentId);
  await database.blobs.bulkDelete(doomed);
  for (const id of doomed) {
    const url = objectUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    objectUrls.delete(id);
  }
  // The service worker kept its own copy of whatever it fetched in plaintext.
  if (doomed.length > 0) await purgeMediaCache();
  return doomed.length;
}

/**
 * Revokes this tab's URLs whenever the vault closes. Decrypted files live only
 * as those URLs, and have to go with the key. Watched from here rather than
 * from a page: the notes and the quick note share one vault, and it can close
 * on either.
 */
function watchVault() {
  if (watching) return;
  watching = true;
  vault.subscribe((unlocked) => {
    if (unlocked) return;
    generation += 1;
    revokeResolvedUrls();
  });
}

/** Drops decrypted blob URLs, for example when the vault auto-locks. */
export function revokeResolvedUrls(): void {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
}
