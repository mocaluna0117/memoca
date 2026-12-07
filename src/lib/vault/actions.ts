"use client";

import { ASK_MS, FILE_MS, timeoutSignal, within } from "@/lib/time-limit";
import type { ConvexReactClient } from "convex/react";
import * as Y from "yjs";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { toArrayBuffer } from "@/lib/bytes";
import { snapshotArg, uploadBytes } from "@/lib/sync/snapshot-upload";
import { ctx } from "@/lib/crypto/context";
import { open, seal } from "@/lib/crypto/primitives";
import { vault } from "@/lib/crypto/vault";
import { db } from "@/lib/db";
import { deviceId } from "@/lib/db/meta";
import { stamp } from "@/lib/sync/clock";
import { discardStaged, purgeLockedBlobs } from "@/lib/media/attachments";
import { purgeMediaCache } from "@/lib/media/media-cache";
import {
  copiesForLock,
  releaseHeldCopies,
  withRelockLock,
  withSwaps,
} from "@/lib/media/relock-copies";
import {
  flushDoc,
  openDoc,
  reloadDoc,
  withDetachedDoc,
  withDocFromStorage,
} from "@/lib/sync/docs";
import { holdWhileSealing } from "@/lib/sync/sealing-hold";
import { attachmentRefs, extractText, firstLine } from "@/lib/sync/ydoc";
import { noteName } from "@/lib/note-name";
import { consentToPlainCopiesOf } from "@/lib/vault/plain-consent";
import { moveApplies, queuedLockMove } from "@/lib/vault/record-writes";
import {
  BY_HAND,
  readLockedBy,
  recordKeyOf,
  sealFiles,
  sealLockedBy,
  writeLockRecord,
} from "@/lib/vault/sealed-record";

export type LockOutcome =
  /**
   * `copiesLeft`, after a lock: files copied in from other notes that could
   * not be given an encrypted copy yet and are still readable where they are.
   */
  | { status: "ok"; copiesLeft?: number }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

/**
 * Turns a plaintext note into an encrypted one.
 *
 * Everything is prepared locally first: the whole document is merged into one
 * snapshot, encrypted, and handed to the server together with the epoch bump.
 * The server deletes the plaintext it was holding in the same transaction, so
 * there is no window in which both versions exist.
 */
export async function lockNote(
  client: ConvexReactClient,
  noteId: string,
  opts: { origin?: "note" | "folder"; folder?: string | null } = {},
): Promise<LockOutcome> {
  // The only pass over the note meanwhile: the editor and the repair pass
  // find it locked and pointing at its copies once this is done.
  return withRelockLock(
    noteId,
    true,
    () => lockOnce(client, noteId, opts.origin ?? "note", opts.folder ?? null),
    () => ({ status: "skipped", reason: "busy" }),
  );
}

/**
 * `folder`: for a folder's lock, the folder whose lock the person locked the
 * note for (vault/lock-intents), written in its sealed record. Not taken from
 * where the note is: that is only what the server says. None: the note's own
 * lock, which no folder's unlock takes off.
 */
async function lockOnce(
  client: ConvexReactClient,
  noteId: string,
  origin: "note" | "folder",
  folder: string | null,
): Promise<LockOutcome> {
  const database = db();
  const note = await database.notes.get(noteId);
  if (!note) return { status: "skipped", reason: "unknownNote" };
  if (note.locked) return { status: "ok" };
  if (!vault.isUnlocked) return { status: "skipped", reason: "vaultLocked" };

  const body = await database.bodies.get(noteId);
  if (!body || body.throughSeq !== note.lastUpdateSeq) {
    return { status: "skipped", reason: "behind" };
  }
  const unpushed = await database.updates
    .where("noteId")
    .equals(noteId)
    .filter((u) => u.pushed === 0)
    .count();
  if (unpushed > 0) return { status: "skipped", reason: "unsent" };
  // A plain file still on its way up would not be among those the lock
  // seals, nor in its record: it goes first.
  if ((await uploadsUnderWay(noteId, true)) > 0) return { status: "skipped", reason: "uploadPending" };

  // Sealing the note's own files would leave a file copied in from another
  // note readable on the server, so the note gets an encrypted copy of each,
  // and the version sealed below already points at them. Nothing about the
  // copies reaches the server readable, and a lock that does not go through
  // leaves the note as it was. A file that cannot be copied now does not hold
  // the lock up: the editor and the repair pass keep trying, and the caller
  // says how many are left.
  const copies = await copiesForLock(client, noteId);
  // The copies the sealed version points at, once the server has it.
  let kept = new Set<string>();
  try {
    const epoch = note.keyEpoch + 1;
    const { key, wrapped } = await vault.createNoteKey(noteId, epoch);
    const ts = stamp(await deviceId());

    // From here until the lock is written here, what the server sends for
    // the note stays out of every open document, and the note's edits typed
    // meanwhile wait (sync/sealing-hold): the version sealed is what storage
    // holds of it once held, and no document here takes in anything else of
    // the server's before the lock is through.
    type Held = { outcome: LockOutcome } | { swaps: Awaited<ReturnType<typeof sealAttachments>> };
    const locked = await holdWhileSealing(noteId, note.lastUpdateSeq, async (): Promise<Held> => {
      const now = await database.notes.get(noteId);
      if (!now || now.locked || now.lastUpdateSeq !== note.lastUpdateSeq) {
        return { outcome: { status: "skipped", reason: "behind" } };
      }
      // What is typed here is stored first: the version sealed is read from
      // storage, not from the document open here.
      await flushDoc(noteId);
      // The edits the sealed version holds, to clear once the server has it:
      // those stored by now. The note can be written in while this goes on
      // (its files are sealed and sent first), and what is stored after this
      // point is not in that version: see the clearing below.
      const stored = await database.updates.where("noteId").equals(noteId).primaryKeys();
      // Its own files, sealed below as part of the lock.
      const attachments = await database.attachments.where("noteId").equals(noteId).toArray();
      const toSeal = attachments.filter((a) => a.status === "committed" && !a.locked);
      const own = new Set(toSeal.map((a) => a.attachmentId));
      const staged = new Set(copies.staged);
      // What the version sealed says of the lock, written afresh (vault/sealed-record):
      // what keeps it locked, and which of the files it shows are its own,
      // sealed now: its own and the copies made for it.
      const by = origin === "note" ? BY_HAND : (folder ?? BY_HAND);
      // Sealed with the new key now: the edit below that writes them cannot wait.
      const recordKey = { noteId, epoch, key };
      const sealedBy = await sealLockedBy(recordKey, by);
      const sealedFiles = await sealFiles(recordKey, [...own, ...staged]);
      let shown = true;
      const { state: merged, used } = await withDocFromStorage(noteId, (doc) => {
        shown = holdsOpen(doc, openDoc(noteId));
        return withSwaps(doc, copies.swaps, (sealed, used) =>
          writeLockRecord(sealed, {
            by: sealedBy,
            files: attachmentRefs(sealed)
              .filter((id) => own.has(id) || (used.has(id) && staged.has(id)))
              .map((id) => [id, sealedFiles.get(id)!] as [string, Uint8Array]),
          }),
        );
      });
      // Shown here and not stored: the version sealed would leave it out,
      // and what is typed next to it after.
      if (!shown) return { outcome: { status: "skipped", reason: "behind" } };
      const snapshot = await seal(key, merged, ctx.yjsSnapshot(noteId, epoch));
      // A note with no title (a quick note, say) is named by its first line,
      // which cannot be read once it is locked: that line becomes its title,
      // sealed with it, so it is still told apart in the list.
      // As the note is now: a rename made since it was first read (as the
      // copies were made) is in the title sealed, not lost with the plain one.
      const name = noteName(now.title, now.preview || body.text);
      const title = !name.standIn ? (now.title ?? "") : name.untitled ? "" : name.text;
      const titleSealed = await seal(
        key,
        new TextEncoder().encode(title),
        ctx.noteTitle(noteId, epoch),
      );

      // Attachments are re-encrypted and re-uploaded; the server deletes the
      // plaintext files as part of the same transaction.
      const swaps = await sealAttachments(client, toSeal);

      const result = await client.mutation(api.vault.lockNote, {
        noteId,
        keyEpoch: epoch,
        coversThroughSeq: note.lastUpdateSeq,
        wrappedKey: wrapped,
        titleSealed: { ct: toArrayBuffer(titleSealed.ct), iv: toArrayBuffer(titleSealed.iv) },
        snapshot: (await snapshotArg(client, snapshot.ct, snapshot.iv)) as never,
        attachments: swaps as never,
        ts,
        origin,
      });
      if (result.status !== "ok") {
        return { outcome: { status: "failed", reason: result.reason ?? "" } };
      }
      kept = used;
      // Sealed pointing at them: the copies may go up now.
      await releaseHeldCopies(copies.staged.filter((id) => used.has(id)));

      await database.snapshots.put({
        noteId,
        data: snapshot.ct,
        iv: snapshot.iv,
        keyEpoch: epoch,
        throughSeq: note.lastUpdateSeq,
      });
      // Only the edits the sealed version holds. Every row of the note was
      // cleared, those stored while the lock was under way with them: the
      // only stored copy of what was typed meanwhile, whose op the server
      // then refused (for the key the note has left) with nothing left to
      // send again. Kept, they are read with the note (they are not sealed)
      // and sent again under its new key (the engine's rebaseNote).
      await database.updates.bulkDelete(stored);
      // The local row changes the same way the server's did, at once: the list
      // must not keep showing the plaintext title until the next pull.
      await database.notes.update(noteId, {
        locked: true,
        keyEpoch: epoch,
        wrappedKey: wrapped,
        lockOrigin: origin,
        title: null,
        titleSealed: { ct: toArrayBuffer(titleSealed.ct), iv: toArrayBuffer(titleSealed.iv) },
        preview: null,
        ts: { ...now.ts, lock: ts, title: ts },
      });
      await database.bodies.put({
        noteId,
        throughSeq: note.lastUpdateSeq,
        keyEpoch: epoch,
        text: null,
        updatedAt: Date.now(),
      });
      // Its files were cached here in plaintext while it was an ordinary note,
      // on disk and by the service worker.
      await purgeLockedBlobs([noteId]);
      if (swaps.length > 0) await purgeMediaCache();
      return { swaps };
    }).finally(() =>
      // Read again, here and in every window, now that it is let go of: as
      // locked, or, the lock not through, with whatever came meanwhile.
      reloadDoc(noteId).catch(() => undefined),
    );
    if ("outcome" in locked) return locked.outcome;
    const { swaps } = locked;
    // A note that is not locked and shows one of the files sealed now may
    // be given a plaintext copy of it, without asking. Once the note is
    // locked here too: the server is asked, which may take a while.
    await allowCopiesElsewhere(
      client,
      noteId,
      swaps.map((swap) => ({
        attachmentId: swap.attachmentId as string,
        wrappedKey: swap.wrappedKey as { ct: ArrayBuffer },
      })),
    ).catch(() => undefined);
    return { status: "ok", copiesLeft: copies.left };
  } finally {
    // Not needed after all: the lock did not go through, or the block went.
    for (const id of copies.staged) {
      if (!kept.has(id)) await discardStaged(id).catch(() => {});
    }
  }
}

/**
 * Whether storage holds all that a document open here shows, but for what
 * is typed in it now (stored as it is typed, and kept past a lock).
 */
function holdsOpen(stored: Y.Doc, open: Y.Doc | undefined): boolean {
  if (!open) return true;
  const has = Y.decodeStateVector(Y.encodeStateVector(stored));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(open))) {
    if (client !== open.clientID && (has.get(client) ?? 0) < clock) return false;
  }
  return true;
}

/**
 * Lets the notes that are not locked and show a file a lock on this device
 * has just sealed be given a plaintext copy of it, here (see plain-consent),
 * while the file is held by the key this lock made for it
 * (consentToPlainCopiesOf). What was sealed are bytes the server gave this
 * device as the note's files: a copy of them gives it nothing it did not
 * have, whatever it answers about which notes show them. The row a file was
 * sealed by is the server's, though: put back as another locked note's file
 * (its own key), the leave does not hold for it.
 */
async function allowCopiesElsewhere(
  client: ConvexReactClient,
  noteId: string,
  sealed: { attachmentId: string; wrappedKey: { ct: ArrayBuffer } }[],
): Promise<void> {
  const byNote = new Map<string, typeof sealed>();
  const keyOf = new Map(sealed.map((file) => [file.attachmentId, file]));
  // As many at a time as the server answers for.
  for (let at = 0; at < sealed.length; at += 50) {
    const shown = await within(
      client.query(api.attachments.usedBy, {
        attachmentIds: sealed.slice(at, at + 50).map((file) => file.attachmentId),
      }),
      ASK_MS,
      "notes showing the files",
    );
    for (const [attachmentId, noteIds] of Object.entries(shown)) {
      const file = keyOf.get(attachmentId);
      if (!file) continue;
      for (const other of noteIds) {
        if (other !== noteId) byNote.set(other, [...(byNote.get(other) ?? []), file]);
      }
    }
  }
  for (const [other, files] of byNote) await consentToPlainCopiesOf(other, files);
}

/** The exact inverse of {@link lockNote}. */
/**
 * For a folder's unlock: the folder, and whether a note whose sealed record
 * names nothing (locked before records were kept) may come unlocked, the
 * person having seen it named and said so.
 */
export type FolderUnlock = { folder: string; unrecorded?: boolean };

export async function unlockNote(
  client: ConvexReactClient,
  noteId: string,
  forFolder?: FolderUnlock,
): Promise<LockOutcome> {
  // Not while the editor or the repair pass is pointing the note at copies
  // only the vault can show.
  return withRelockLock(
    noteId,
    true,
    () => unlockOnce(client, noteId, forFolder),
    () => ({ status: "skipped", reason: "busy" }),
  );
}

async function unlockOnce(
  client: ConvexReactClient,
  noteId: string,
  forFolder?: FolderUnlock,
): Promise<LockOutcome> {
  const database = db();
  const note = await database.notes.get(noteId);
  if (!note) return { status: "skipped", reason: "unknownNote" };
  if (!note.locked) return { status: "ok" };
  if (!vault.isUnlocked || !note.wrappedKey) {
    return { status: "skipped", reason: "vaultLocked" };
  }

  const body = await database.bodies.get(noteId);
  if (!body || body.throughSeq !== note.lastUpdateSeq) {
    return { status: "skipped", reason: "behind" };
  }
  // Until its sealed body is here, what is here is only what it was before
  // its lock: unlocked from that, what was written under the lock elsewhere
  // would be written over. A folder's unlock goes by the note's record, in
  // that body, too.
  if (body.keyEpoch !== note.keyEpoch) {
    return { status: "skipped", reason: "behind" };
  }
  // A folder's unlock takes off only what its lock keeps locked, by the
  // note's own sealed word: where the note is and why it is locked are the
  // server's to say. One that says nothing is the person's to decide.
  // Before waiting on anything still to send: one it leaves locked waits for nothing.
  // Read from storage alone, what is typed here stored first: the note as
  // every device reads it.
  if (forFolder) {
    // Moved by the person here since, not written in the record yet: as
    // they left it, wherever the server says it is now.
    const moved = await queuedLockMove(noteId, note.keyEpoch);
    if (moved && moved.to !== forFolder.folder) return { status: "skipped", reason: "notThisLock" };
    await flushDoc(noteId);
    const recordKey = await recordKeyOf(note);
    let said = await withDocFromStorage(noteId, (doc) => readLockedBy(doc, recordKey));
    if (moved && said.state === "said" && moveApplies(moved, said.by)) {
      said = { state: "said", by: moved.to };
    }
    if (said.state === "absent" && !forFolder.unrecorded) {
      return { status: "skipped", reason: "unrecorded" };
    }
    if (said.state === "unreadable" || (said.state === "said" && said.by !== forFolder.folder)) {
      return { status: "skipped", reason: "notThisLock" };
    }
  }

  // Edits still on their way would be written under the old key epoch and
  // refused once the lock is off, so they go first.
  const unpushed = await database.updates
    .where("noteId")
    .equals(noteId)
    .filter((u) => u.pushed === 0)
    .count();
  if (unpushed > 0) return { status: "skipped", reason: "unsent" };
  // Files still on their way would go up encrypted under an ordinary note:
  // only stored ones are turned back. So they go first, a copy the editor
  // just made included.
  if ((await uploadsUnderWay(noteId)) > 0) return { status: "skipped", reason: "uploadPending" };

  const key = await vault.noteKey(noteId, note.keyEpoch, note.wrappedKey);
  const epoch = note.keyEpoch + 1;
  const unlockTs = stamp(await deviceId());
  // The edits the unlocked version holds: those stored by now (see lockOnce).
  const stored = await database.updates.where("noteId").equals(noteId).primaryKeys();
  const merged = await withDetachedDoc(noteId, (doc) => Y.encodeStateAsUpdate(doc));

  let title = "";
  if (note.titleSealed) {
    const plain = await open(
      key,
      new Uint8Array(note.titleSealed.ct),
      new Uint8Array(note.titleSealed.iv),
      ctx.noteTitle(noteId, note.keyEpoch),
    );
    title = new TextDecoder().decode(plain);
  }
  const text = await withDetachedDoc(noteId, (doc) => extractText(doc));

  const attachments = await database.attachments.where("noteId").equals(noteId).toArray();
  // Only the files the note shows: its document, sealed, says which. Which
  // note a file belongs to is otherwise only what its row says, which the
  // server writes: another locked note's files, said to be this one's, went
  // up decrypted with it.
  const shown = new Set(await withDetachedDoc(noteId, (doc) => attachmentRefs(doc)));
  // Every file read and opened first, and only then any sent: one that could
  // not be fetched, after others had gone up decrypted, left those in storage
  // with the note still locked.
  const opened: { attachmentId: string; plain: Uint8Array; meta: { name: string; mime: string } }[] = [];
  for (const attachment of attachments) {
    if (attachment.status !== "committed" || !attachment.locked) continue;
    if (!shown.has(attachment.attachmentId)) continue;
    if (!attachment.wrappedKey || !attachment.contentIv) continue;
    const urls = await within(
      client.query(api.attachments.urls, { attachmentIds: [attachment.attachmentId] }),
      ASK_MS,
      "attachment address",
    );
    const url = urls[attachment.attachmentId];
    if (!url) continue;

    const attKey = await vault.attachmentKey(attachment.attachmentId, attachment.wrappedKey);
    const cipher = new Uint8Array(
      await (await fetch(url, { signal: timeoutSignal(FILE_MS) })).arrayBuffer(),
    );
    const plain = await open(
      attKey,
      cipher,
      new Uint8Array(attachment.contentIv),
      ctx.attachmentBody(attachment.attachmentId),
    );
    let meta: { name: string; mime: string; noteId?: string } = {
      name: "file",
      mime: "application/octet-stream",
    };
    if (attachment.metaSealed) {
      const raw = await open(
        attKey,
        new Uint8Array(attachment.metaSealed.ct),
        new Uint8Array(attachment.metaSealed.iv),
        ctx.attachmentMeta(attachment.attachmentId),
      );
      meta = JSON.parse(new TextDecoder().decode(raw)) as typeof meta;
    }
    // Sealed as another note's (files sealed since name their note): not this one's to turn back.
    if (meta.noteId !== undefined && meta.noteId !== noteId) continue;
    opened.push({ attachmentId: attachment.attachmentId, plain, meta });
  }

  // What goes up decrypted is let go of if the unlock never reaches the
  // server (one it refuses, it lets go of itself): not left in storage, in
  // plaintext, with the note still locked.
  const uploaded: Id<"_storage">[] = [];
  let result: { status: string; reason?: string };
  try {
    const swaps: Record<string, unknown>[] = [];
    for (const { attachmentId, plain, meta } of opened) {
      const storageId = await uploadBytes(client, plain, meta.mime);
      uploaded.push(storageId);
      swaps.push({
        attachmentId,
        storageId,
        bytes: plain.byteLength,
        name: meta.name,
        mime: meta.mime,
      });
    }
    const snapshot = await snapshotArg(client, merged);
    if (snapshot.storageId) uploaded.push(snapshot.storageId);
    result = await client.mutation(api.vault.unlockNote, {
      noteId,
      keyEpoch: epoch,
      coversThroughSeq: note.lastUpdateSeq,
      title,
      preview: firstLine(text, 160),
      snapshot: snapshot as never,
      attachments: swaps as never,
      ts: unlockTs,
      // For the person's other devices: the unlock was theirs (vault/unlock-proof).
      proof: (await vault.sealUnlockProof(noteId, epoch)) as never,
    });
  } catch (error) {
    if (uploaded.length > 0) {
      await client.mutation(api.notes.discardUploads, { storageIds: uploaded }).catch(() => undefined);
    }
    throw error;
  }
  if (result.status !== "ok") return { status: "failed", reason: result.reason ?? "" };

  await database.snapshots.put({
    noteId,
    data: merged,
    keyEpoch: epoch,
    throughSeq: note.lastUpdateSeq,
  });
  // Only the edits that version holds, as in lockOnce. Those stored while
  // the unlocking was under way are sealed under the key the note has now
  // left, which nothing could read once this is done: opened with it here,
  // while it is in hand, and kept as they were typed, to be sent again
  // under the note's new epoch. One that cannot be opened goes, as before.
  await database.updates.bulkDelete(stored);
  const kept = new Set(stored);
  for (const update of await database.updates.where("noteId").equals(noteId).toArray()) {
    if (update.localId === undefined || kept.has(update.localId) || !update.iv) continue;
    try {
      const plain = await open(
        key,
        new Uint8Array(update.data),
        new Uint8Array(update.iv),
        ctx.yjsUpdate(noteId, update.keyEpoch),
      );
      await database.updates.put({ ...update, data: plain, iv: undefined });
    } catch {
      await database.updates.delete(update.localId);
    }
  }
  await database.notes.update(noteId, {
    locked: false,
    keyEpoch: epoch,
    wrappedKey: undefined,
    lockOrigin: undefined,
    title,
    titleSealed: undefined,
    preview: firstLine(text, 160),
    ts: { ...note.ts, lock: unlockTs, title: unlockTs },
  });
  await database.bodies.put({
    noteId,
    throughSeq: note.lastUpdateSeq,
    keyEpoch: epoch,
    text,
    updatedAt: Date.now(),
  });
  await reloadDoc(noteId);
  return { status: "ok" };
}

/**
 * How many of a note's files this device is still sending, or still to
 * confirm as sent. `plainOnly` counts only those going up in plaintext.
 */
export async function uploadsUnderWay(noteId: string, plainOnly = false): Promise<number> {
  const database = db();
  const files = new Set(
    (
      await database.attachments
        .where("noteId")
        .equals(noteId)
        .filter((file) => !plainOnly || !file.locked)
        .primaryKeys()
    ).map(String),
  );
  const [uploading, committing] = await Promise.all([
    database.pendingUploads
      .where("noteId")
      .equals(noteId)
      .filter((row) => !plainOnly || !row.locked)
      .count(),
    database.outbox
      .where("kind")
      .equals("attachment.commit")
      .filter((op) => files.has(op.entityId))
      .count(),
  ]);
  return uploading + committing;
}

/**
 * Encrypts plaintext attachments under fresh keys and uploads the result,
 * returning the swaps for the server to put in place of the plain files.
 * Files whose storage is gone are left out; the server decides what that
 * means for the lock.
 */
export async function sealAttachments(
  client: ConvexReactClient,
  attachments: { attachmentId: string; noteId: string; name: string | null; mime: string | null }[],
): Promise<Record<string, unknown>[]> {
  const swaps: Record<string, unknown>[] = [];
  for (const attachment of attachments) {
    const urls = await within(
      client.query(api.attachments.urls, { attachmentIds: [attachment.attachmentId] }),
      ASK_MS,
      "attachment address",
    );
    const url = urls[attachment.attachmentId];
    if (!url) continue;
    // Not kept by the browser: the plaintext is about to be deleted.
    const response = await fetch(url, { cache: "no-store", signal: timeoutSignal(FILE_MS) });
    // Its storage gone: left out, as one with no address is.
    if (response.status === 404) continue;
    // Any other answer that is not the file: the lock stops here. Read on,
    // the answer's body (an error's page) was taken for the file, sealed
    // and put in its place, and the server then deleted the file itself.
    if (!response.ok) throw new Error(`attachment download failed: ${response.status}`);
    const plain = new Uint8Array(await response.arrayBuffer());

    const attKey = await vault.createAttachmentKey(attachment.attachmentId);
    const encrypted = await seal(attKey.key, plain, ctx.attachmentBody(attachment.attachmentId));
    const meta = await seal(
      attKey.key,
      // The note it is sealed as, which only the vault can read (see unlockOnce).
      new TextEncoder().encode(
        JSON.stringify({ name: attachment.name, mime: attachment.mime, noteId: attachment.noteId }),
      ),
      ctx.attachmentMeta(attachment.attachmentId),
    );
    const storageId = await uploadBytes(client, encrypted.ct, "application/octet-stream");
    swaps.push({
      attachmentId: attachment.attachmentId,
      storageId,
      bytes: encrypted.ct.byteLength,
      metaSealed: { ct: toArrayBuffer(meta.ct), iv: toArrayBuffer(meta.iv) },
      wrappedKey: attKey.wrapped,
      contentIv: toArrayBuffer(encrypted.iv),
    });
  }
  return swaps;
}
