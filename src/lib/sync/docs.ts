"use client";

import { uuidv7 } from "uuidv7";
import * as Y from "yjs";
import { toArrayBuffer, toBytes } from "@/lib/bytes";
import { type BodyState, type LocalUpdate, db } from "@/lib/db";
import { vault } from "@/lib/crypto/vault";
import { migrateOldQuickBody } from "@/lib/quick/body";
import type { Note } from "@/lib/types";
import { reportAlert } from "./alerts";
import { clockOffset } from "./clock";
import { enqueue } from "./outbox";
import { onPeers, tellPeers } from "./peers";
import { sealingSince } from "./sealing-hold";
import { linkTargets } from "@/lib/note-links";
import {
  LOCK_RECORD,
  forgetSealedFiles,
  recordKeyOf,
  rememberSealedFiles,
  sealedFilesIn,
} from "@/lib/vault/sealed-record";
import { ORIGIN, attachmentRefs, extractText, firstLine } from "./ydoc";

/** Local edits are batched for this long before becoming one update row. */
const FLUSH_MS = 500;
/**
 * Bytes one update row may hold: it is stored in one row on the server,
 * which holds about 1 MiB with its other fields (the server refuses more as
 * `tooLarge`). Edits are stored and sent in pieces under this.
 */
export const UPDATE_BYTE_LIMIT = 900_000;

/**
 * The buffered edits in pieces under the limit, each merged into one update,
 * in the order they were made. One edit alone over the limit (a huge paste)
 * is a piece by itself, as it is: it cannot be split, and the server says so.
 */
export function piecesOf(buffer: Uint8Array[], limit = UPDATE_BYTE_LIMIT): Uint8Array[] {
  const pieces: Uint8Array[] = [];
  let group: Uint8Array[] = [];
  let bytes = 0;
  const close = () => {
    if (group.length > 0) pieces.push(group.length === 1 ? group[0]! : Y.mergeUpdates(group));
    group = [];
    bytes = 0;
  };
  for (const update of buffer) {
    if (group.length > 0 && bytes + update.byteLength > limit) close();
    group.push(update);
    bytes += update.byteLength;
  }
  close();
  return pieces;
}
/**
 * A note typed in has its updatedAt (its place in the lists, and the time
 * they show) written this often, rather than with every flush: each write
 * runs every list that shows the note again.
 */
export const STAMP_EVERY_MS = 10_000;

/**
 * A note's first line (its preview, in the lists) changed as it is typed in
 * is written at once, then at most this often, the latest as it is then:
 * each write runs every list that shows the note again, the whole of a
 * list of hundreds, and sends the line. Typing the first line, that was
 * every flush (twice a second). Written at once as the note closes, and as
 * the page goes, whatever is still to be written.
 */
export const PREVIEW_EVERY_MS = 2_000;

type Handle = {
  noteId: string;
  doc: Y.Doc;
  keyEpoch: number;
  refs: number;
  buffer: Uint8Array[];
  /** The write under way, if one is: the next waits for it. */
  writing: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the note's updatedAt was last written for edits made here. */
  stampedAt: number;
  /** The write of it due for the edits since, while one waits. */
  stampTimer: ReturnType<typeof setTimeout> | null;
  /** When the note's first line was last written for edits made here. */
  previewAt: number;
  /** The first line still to be written, and the write of it due, while one waits. */
  previewDue: { preview: string; timer: ReturnType<typeof setTimeout> } | null;
  /**
   * Built while the vault was closed: a locked note, its sealed parts left
   * out, so empty. Built again before an editor gets it once the vault is
   * open (acquireDoc), or read again in place for one that has it then.
   */
  withoutKey: boolean;
  /**
   * The epoch at which this document was given an id to write under that
   * the server has never seen (see {@link writeUnseen}), or null.
   */
  unseenAt: number | null;
  detach: () => void;
};

const handles = new Map<string, Handle>();
const bodyListeners = new Set<(noteId: string) => void>();
/** Writes that have taken edits out of a buffer but not stored them yet. */
const writesInFlight = new Set<Promise<void>>();

/**
 * Whether any typed edit is not in local storage yet: still in a buffer, or
 * being written. The vault waits on this before closing, because a locked
 * note's edits can only be written while its key is available.
 */
export function hasUnsavedEdits(): boolean {
  if (writesInFlight.size > 0) return true;
  for (const handle of handles.values()) if (handle.buffer.length > 0) return true;
  return false;
}

export function onBodyChanged(listener: (noteId: string) => void): () => void {
  bodyListeners.add(listener);
  return () => bodyListeners.delete(listener);
}

function announce(noteId: string) {
  for (const listener of bodyListeners) listener(noteId);
}

/**
 * Rebuilds a note's CRDT document from what this device has stored: the merged
 * snapshot first, then every update on top, decrypting as needed. Whether
 * sealed parts were left out, the vault being closed.
 */
async function hydrate(
  noteId: string,
  note: Note | undefined,
  doc: Y.Doc,
  { skip }: { skip?: (update: LocalUpdate) => boolean } = {},
): Promise<boolean> {
  const database = db();
  const snapshot = await database.snapshots.get(noteId);
  const updates = (await database.updates.where("noteId").equals(noteId).toArray()).filter(
    (update) => !skip?.(update),
  );
  updates.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));

  const locked = note?.locked === true;
  // Being locked here: what the server sent for it after the version the
  // lock seals stays out of it (sealing-hold).
  const since =
    !locked && updates.some((update) => !update.iv && update.pushed === 1)
      ? await sealingSince(noteId)
      : undefined;
  // Locked elsewhere, and the sealed body that came of it not here yet: what
  // this device held before the lock is all it has of the note until then.
  const sealedBodyAwaited =
    locked && ((await database.bodies.get(noteId))?.keyEpoch ?? -1) < note!.keyEpoch;
  const vaultOpen = vault.isUnlocked;
  let leftOut = false;
  const key =
    locked && note?.wrappedKey && vaultOpen
      ? await vault
          .noteKey(noteId, note.keyEpoch, note.wrappedKey)
          .catch((cause: unknown) => Promise.reject(unreadable("鍵", cause)))
      : null;

  // Snapshots and incremental updates are sealed under different contexts, so
  // the right one has to be named here or authentication fails. `own`: an
  // edit made on this device and not sent yet. `beforeLock`: the part's mark
  // of being held here when a lock from elsewhere arrived (apply.ts).
  const applyOne = async (
    kind: "snapshot" | "update",
    data: Uint8Array,
    iv: Uint8Array | undefined,
    epoch: number,
    { own = false, beforeLock }: { own?: boolean; beforeLock?: number } = {},
  ) => {
    if (!iv) {
      // A locked note's content is all sealed but for what was typed here
      // while it was being locked, on its way to be sealed (the engine's
      // rebaseNote), and what this device held before a lock elsewhere,
      // until the sealed body arrives: marked so as the lock came, its epoch
      // and the epoch it says it is of being only what the server says.
      // Anything else unsealed is what it held before (in the sealed body
      // too), or written by whoever can write to the server, which has no
      // key: not part of it.
      const before = sealedBodyAwaited && beforeLock === note!.keyEpoch && epoch < note!.keyEpoch;
      if (locked && !own && !before) return;
      Y.applyUpdate(doc, data, ORIGIN.load);
      return;
    }
    if (!key) {
      // Locked and no key: the document stays empty on purpose.
      if (!vaultOpen) leftOut = true;
      return;
    }
    const { open } = await import("@/lib/crypto/primitives");
    const { ctx } = await import("@/lib/crypto/context");
    const context =
      kind === "snapshot" ? ctx.yjsSnapshot(noteId, epoch) : ctx.yjsUpdate(noteId, epoch);
    const plain = await open(key, data, iv, context);
    Y.applyUpdate(doc, plain, ORIGIN.load);
  };

  if (snapshot) {
    await applyOne("snapshot", snapshot.data, snapshot.iv, snapshot.keyEpoch, {
      beforeLock: snapshot.beforeLock,
    }).catch((cause: unknown) =>
      Promise.reject(unreadable(`全体の写し（世代 ${snapshot.keyEpoch}）`, cause)),
    );
  }
  for (const update of updates) {
    if (since !== undefined && !update.iv && update.pushed === 1 && (update.seq ?? 0) > since) {
      continue;
    }
    const own = update.pushed === 0;
    // This device's own, sealed under an epoch the note has left (locked
    // again elsewhere): kept to be opened with that epoch's key and sent
    // again under the new one (sync/engine rebaseNote), read once it is.
    if (own && update.iv && locked && update.keyEpoch !== note!.keyEpoch) continue;
    await applyOne("update", update.data, update.iv, update.keyEpoch, {
      own,
      beforeLock: update.beforeLock,
    }).catch((cause: unknown) =>
      Promise.reject(
        unreadable(`編集 ${update.seq ?? "未送信"}（世代 ${update.keyEpoch}）`, cause),
      ),
    );
  }
  // What the note's sealed record says of its files, for showing them (see
  // vault/sealed-record): only as read with its key, from its sealed body. A
  // plain note's says nothing.
  if (!locked) forgetSealedFiles(noteId);
  else if (key && !sealedBodyAwaited) {
    const files = await sealedFilesIn(doc, { noteId, epoch: note!.keyEpoch, key });
    rememberSealedFiles(noteId, files);
  }
  return leftOut;
}

/** A part of a locked note that could not be read, named, keeping the error's own name. */
function unreadable(part: string, cause: unknown): Error {
  const { name, message } = (cause ?? {}) as { name?: string; message?: string };
  const error = new Error(`${part}: ${message ?? String(cause)}`, { cause });
  if (name) error.name = name;
  return error;
}

async function flush(handle: Handle): Promise<void> {
  if (handle.timer) clearTimeout(handle.timer);
  handle.timer = null;
  // One write at a time, in the order the edits were made. A write that
  // fails puts its edits back, and the next takes them along with its own:
  // written while the first was still under way, those would be stored
  // before the edits they build on, and could not be read without them. It
  // also means a flush that returns has stored everything made before it,
  // rather than leaving some to a write that may yet fail.
  while (handle.writing) await handle.writing.catch(() => {});
  if (handle.buffer.length === 0) return;
  const pieces = piecesOf(handle.buffer);
  handle.buffer = [];
  const writing = writePieces(handle, pieces);
  handle.writing = writing;
  writesInFlight.add(writing);
  try {
    await writing;
  } finally {
    writesInFlight.delete(writing);
    handle.writing = null;
  }
}

/**
 * Writes the pieces in order, each stored and queued on its own. A write
 * that fails puts its piece and those after it back, ahead of anything
 * typed since, to be written with it by the next flush, whatever brings
 * that on (the next edit, the note closing, the page being hidden): every
 * later edit builds on it. Said, as a store that fails and the next that
 * works are (lib/sync/alerts), for the badge.
 */
async function writePieces(handle: Handle, pieces: Uint8Array[]): Promise<void> {
  let stored = false;
  for (let at = 0; at < pieces.length; at += 1) {
    let outcome: Awaited<ReturnType<typeof write>>;
    try {
      outcome = await write(handle, pieces[at]!);
    } catch (error) {
      handle.buffer.unshift(...pieces.slice(at));
      reportAlert("saveFailed");
      throw error;
    }
    if (outcome === "stored") {
      stored = true;
      continue;
    }
    // Kept for later (a locked note with the vault closed): those after it
    // wait with it, in order. Dropped (the note gone): they go with it.
    if (outcome === "kept") handle.buffer.unshift(...pieces.slice(at + 1));
    break;
  }
  if (stored) reportAlert("saveOk");
}

/**
 * An edit to a note deleted for good, as that was taken in here: added to
 * what was kept of it, where it is a quick note tab put into another
 * elsewhere not yet made a tab of its own (lib/quick/rescue-stash): written
 * in another window, or an image put in, after the deletion came. Gone
 * with it otherwise.
 */
async function storeGone(noteId: string, merged: Uint8Array): Promise<"stored" | "dropped"> {
  const { appendLate } = await import("@/lib/quick/rescue-stash");
  return (await appendLate(noteId, merged)) ? "stored" : "dropped";
}

async function write(handle: Handle, merged: Uint8Array): Promise<"stored" | "kept" | "dropped"> {
  const database = db();
  const note = await database.notes.get(handle.noteId);
  if (!note) return storeGone(handle.noteId, merged);

  const opId = uuidv7();
  let data = merged;
  let iv: Uint8Array | undefined;

  if (note.locked) {
    if (!note.wrappedKey || !vault.isUnlocked) {
      // Cannot encrypt right now; keep the edit buffered rather than writing
      // readable bytes anywhere.
      handle.buffer.unshift(merged);
      return "kept";
    }
    const key = await vault.noteKey(handle.noteId, note.keyEpoch, note.wrappedKey);
    const { seal } = await import("@/lib/crypto/primitives");
    const { ctx } = await import("@/lib/crypto/context");
    const sealed = await seal(key, merged, ctx.yjsUpdate(handle.noteId, note.keyEpoch));
    data = sealed.ct;
    iv = sealed.iv;
  }

  // Stored and queued together, or neither: stored but never queued, an
  // update would never reach the server, where nothing built on it could be
  // read, and it would be stored a second time when written again.
  // The note read again as it is stored: deleted for good meanwhile (as
  // the pull took that in), what is stored now would be left behind.
  let gone = false;
  await database.transaction("rw", [database.notes, database.updates, database.outbox], async () => {
    if (!(await database.notes.get(handle.noteId))) {
      gone = true;
      return;
    }
    await database.updates.add({
      noteId: handle.noteId,
      seq: null,
      opId,
      keyEpoch: note.keyEpoch,
      data,
      iv,
      pushed: 0,
      createdAt: Date.now(),
    });

    await enqueue({
      opId,
      kind: "update",
      entityId: handle.noteId,
      payload: {
        kind: "update",
        noteId: handle.noteId,
        keyEpoch: note.keyEpoch,
        payload: toArrayBuffer(data),
        ...(iv ? { iv: toArrayBuffer(iv) } : {}),
      },
    });
  });
  if (gone) return storeGone(handle.noteId, merged);

  // Stored: this device's other windows with it open take it in at once.
  tellPeers(
    note.locked
      ? { kind: "reload", noteId: handle.noteId }
      : { kind: "update", noteId: handle.noteId, update: merged },
  );

  // The searchable text and the list preview both come from the document, and
  // are kept in plaintext only when the note itself is not locked. Changed in
  // place: how far the stored body reaches (throughSeq) is the pull's to
  // write (sync/apply), and read here and written back whole, a save could
  // put it back to before an advance the pull made meanwhile. The reading
  // (search/yomi) covered the text as it was: taken again when missing.
  const text = extractText(handle.doc);
  // Nor is the key epoch it is under: a save is not the sealed body of a
  // lock made elsewhere, and moved on by it, what is here would pass for
  // that body (unlocking, templates) and it would never be fetched.
  const body = {
    text: note.locked ? null : text,
    links: note.locked ? [] : linkTargets(handle.doc),
    reading: undefined,
    updatedAt: Date.now(),
  };
  await database.transaction("rw", database.bodies, async () => {
    if ((await database.bodies.update(handle.noteId, body)) === 0) {
      // A locked note's first row here is not its sealed body either: under
      // no epoch, so that body is still fetched whole and waited for.
      await database.bodies.put({
        noteId: handle.noteId,
        throughSeq: 0,
        keyEpoch: note.locked ? -1 : note.keyEpoch,
        ...body,
      });
    }
  });

  if (!note.locked) {
    const preview = firstLine(text, 160);
    // On the clock as the server's answers have corrected it: compared with
    // the server's own stamps, on other devices and in the lists here.
    const now = Date.now() + clockOffset();
    if (preview !== note.preview || handle.previewDue) {
      const since = Date.now() - handle.previewAt;
      if (since >= PREVIEW_EVERY_MS) {
        if (handle.previewDue) clearTimeout(handle.previewDue.timer);
        handle.previewDue = null;
        if (preview !== note.preview) await writePreview(handle, preview);
      } else if (handle.previewDue) {
        // Due already: written as it is then.
        handle.previewDue.preview = preview;
      } else {
        handle.previewDue = {
          preview,
          timer: setTimeout(() => void writeDuePreview(handle), PREVIEW_EVERY_MS - since),
        };
      }
    } else if (now - handle.stampedAt >= STAMP_EVERY_MS) {
      await database.notes.update(handle.noteId, { updatedAt: now });
      handle.stampedAt = now;
    } else if (!handle.stampTimer) {
      // Within STAMP_EVERY_MS of the last: written once that is up, for
      // these edits and any flushed before then. A note opened afresh is
      // stamped by its first flush, so the lists put it first at once.
      handle.stampTimer = setTimeout(
        () => void stamp(handle),
        handle.stampedAt + STAMP_EVERY_MS - now,
      );
    }
  }
  announce(handle.noteId);
  return "stored";
}

/**
 * Writes a note's first line, and its updatedAt with it, and sends the line.
 * Sent on its own, never bundled with the title: this runs on every
 * meaningful body edit, and a title read before it would overwrite a rename
 * made in between.
 */
async function writePreview(handle: Handle, preview: string): Promise<void> {
  const database = db();
  // On the clock as the server's answers have corrected it: compared with
  // the server's own stamps, on other devices and in the lists here.
  const now = Date.now() + clockOffset();
  handle.previewAt = Date.now();
  const { stamp: clockStamp } = await import("./clock");
  const { deviceId } = await import("@/lib/db/meta");
  const ts = clockStamp(await deviceId());
  // Its own stamp only: the whole `ts` written from a row read before would
  // put back a rename's stamp made since.
  await database.notes.update(handle.noteId, {
    preview,
    updatedAt: now,
    "ts.preview": ts,
  });
  // Stamped with it: a write due for the edits before has nothing to add.
  if (handle.stampTimer) clearTimeout(handle.stampTimer);
  handle.stampTimer = null;
  handle.stampedAt = now;
  await enqueue({
    kind: "note",
    entityId: handle.noteId,
    payload: { kind: "note", noteId: handle.noteId, preview: { value: preview, ts } },
  });
}

/**
 * Writes the first line that waited (PREVIEW_EVERY_MS), if the note still
 * holds another: once the wait is up, or now, as the note closes or the page
 * goes. Not for a note gone or locked since.
 */
async function writeDuePreview(handle: Handle): Promise<void> {
  const due = handle.previewDue;
  if (!due) return;
  clearTimeout(due.timer);
  handle.previewDue = null;
  const note = await db().notes.get(handle.noteId);
  if (!note || note.locked || note.preview === due.preview) return;
  await writePreview(handle, due.preview);
}

/**
 * Writes the note's updatedAt now, for the edits flushed since it was last
 * written: once STAMP_EVERY_MS is up, or as the note closes before that.
 */
async function stamp(handle: Handle): Promise<void> {
  if (handle.stampTimer) clearTimeout(handle.stampTimer);
  handle.stampTimer = null;
  // Closed, and opened again meanwhile: the new document stamps for itself.
  if (handles.get(handle.noteId) !== handle) return;
  const database = db();
  const note = await database.notes.get(handle.noteId);
  // Gone, or locked since: as a flush leaves it.
  if (!note || note.locked) return;
  const now = Date.now() + clockOffset();
  handle.stampedAt = now;
  await database.notes.update(handle.noteId, { updatedAt: now });
}

/**
 * Puts the body of a quick note written before its body was shaped as
 * BlockNote shapes it into that shape, as an edit like any other: the
 * observer records it, and it is saved and sent, encrypted for a locked
 * note. Once stored, the note opens in the new shape and is left alone.
 *
 * Two devices that both rewrite the note before either has the other's
 * rewrite leave two copies of the body: the editor shows one, and drops the
 * other with anything typed into it meanwhile. That takes opening the note
 * on both while one is offline, since online a rewrite is sent within a
 * second or so. A copy known to be behind the server is not rewritten, as
 * what it lacks may be just such a rewrite. Nor is a locked note while the
 * vault is closed: what could not be read is not in the document.
 */
function migrateIfWhole(doc: Y.Doc, note: Note | undefined, body: BodyState | undefined): void {
  if (!note || !body || body.keyEpoch !== note.keyEpoch || body.throughSeq < note.lastUpdateSeq) {
    return;
  }
  if (note.locked && !vault.isUnlocked) return;
  try {
    migrateOldQuickBody(doc);
  } catch (error) {
    // The note opens as it is rather than not at all, and a body that came
    // in is still taken in. What could fail is done before the rewrite
    // writes anything, so the body is as it was.
    console.warn("Could not rewrite an old quick note's body", error);
  }
}

/** Documents being built from storage, shared by everyone who asks meanwhile. */
const opening = new Map<string, Promise<Handle>>();

let hearingPeers = false;

/**
 * Takes in what this device's other windows changed in a note open here
 * too, stored by them already (see peers.ts): as a change from elsewhere,
 * not to be stored and sent again.
 */
function hearPeers(): void {
  if (hearingPeers) return;
  hearingPeers = true;
  onPeers((message) => {
    if (message.kind === "update") applyRemote(message.noteId, message.update);
    else if (message.kind === "reload") void reloadDoc(message.noteId, { fromPeer: true });
  });
}

async function openHandle(noteId: string): Promise<Handle> {
  hearPeers();
  const doc = new Y.Doc();
  const database = db();
  const [note, body] = await Promise.all([database.notes.get(noteId), database.bodies.get(noteId)]);
  let withoutKey: boolean;
  try {
    withoutKey = await hydrate(noteId, note, doc);
  } catch (error) {
    doc.destroy();
    throw error;
  }

  const handle: Handle = {
    noteId,
    doc,
    keyEpoch: note?.keyEpoch ?? 0,
    refs: 0,
    buffer: [],
    writing: null,
    timer: null,
    stampedAt: 0,
    stampTimer: null,
    previewAt: 0,
    previewDue: null,
    withoutKey,
    unseenAt: null,
    detach: () => {},
  };

  const observer = (update: Uint8Array, origin: unknown) => {
    if (origin === ORIGIN.remote || origin === ORIGIN.load) return;
    handle.buffer.push(update);
    if (!handle.timer) handle.timer = setTimeout(() => void flush(handle), FLUSH_MS);
  };
  doc.on("update", observer);
  // Its record changed, here or by an edit from elsewhere: taken in, while the note is locked.
  const record = doc.getMap(LOCK_RECORD);
  const recordChanged = () => {
    void (async () => {
      const [now, body] = await Promise.all([db().notes.get(noteId), db().bodies.get(noteId)]);
      if (!now?.locked || handle.withoutKey || !vault.isUnlocked) return;
      if ((body?.keyEpoch ?? -1) < now.keyEpoch) return;
      rememberSealedFiles(noteId, await sealedFilesIn(doc, await recordKeyOf(now)));
    })().catch(() => undefined);
  };
  record.observe(recordChanged);
  handle.detach = () => {
    doc.off("update", observer);
    record.unobserve(recordChanged);
  };

  // Before any editor gets the document. A body that is not here yet is
  // rewritten once it is (migrateOpenDoc).
  migrateIfWhole(doc, note, body);

  handles.set(noteId, handle);
  return handle;
}

/**
 * The note's live document, shared by everyone who has it open. Two callers
 * asking while it is still being built get the same one: two documents for
 * one note would each save only their own edits.
 */
export async function acquireDoc(noteId: string): Promise<Y.Doc> {
  for (;;) {
    let handle = handles.get(noteId);
    if (!handle) {
      let pending = opening.get(noteId);
      if (!pending) {
        pending = openHandle(noteId).finally(() => opening.delete(noteId));
        opening.set(noteId, pending);
      }
      handle = await pending;
    }
    // Built ahead while the vault was closed (a locked note's row pressed,
    // then the vault opened from its pane): empty, and an editor given it
    // showed an empty note until another was opened, and could write an
    // empty first block of its own into it. Built again, now with the key.
    if (handle.withoutKey && vault.isUnlocked && dropUnheld(handle)) continue;
    handle.refs += 1;
    return handle.doc;
  }
}

/**
 * Lets go of a document nobody holds and nothing waits to be saved from,
 * at once: for it to be built again. Whether it was.
 */
function dropUnheld(handle: Handle): boolean {
  if (handle.refs > 0 || handle.buffer.length > 0 || handle.writing || handle.timer) return false;
  if (handle.previewDue || handle.stampTimer) return false;
  handle.detach();
  handle.doc.destroy();
  if (handles.get(handle.noteId) === handle) handles.delete(handle.noteId);
  return true;
}

export async function releaseDoc(noteId: string): Promise<void> {
  const handle = handles.get(noteId);
  if (!handle) return;
  handle.refs -= 1;
  if (handle.refs > 0) return;
  await closeUnheld(handle);
}

/** A document nobody holds: its last edits saved, then let go of, unless someone took it up meanwhile. */
async function closeUnheld(handle: Handle): Promise<void> {
  if (handle.timer) clearTimeout(handle.timer);
  handle.timer = null;
  // If this fails, the document stays as it is, held by nobody, with the
  // edits it could not store still in it: whoever opens the note next gets
  // it back, those edits included, and the next flush writes them first.
  await flush(handle);
  // Opened again while its last edits were being written: someone is using
  // it, so it stays.
  if (handle.refs > 0) return;
  // The first line, and the updatedAt, due for its last edits: now, not once it is gone.
  if (handle.previewDue) await writeDuePreview(handle);
  if (handle.stampTimer) await stamp(handle);
  // Opened again while that was written: likewise.
  if (handle.refs > 0) return;
  handle.detach();
  handle.doc.destroy();
  if (handles.get(handle.noteId) === handle) handles.delete(handle.noteId);
}

/** How long a document built ahead of time (warmDoc) waits for the editor before it is let go of. */
export const WARM_MS = 30_000;

/**
 * Starts building a note's document from storage now, before its editor asks
 * for it: as its row is pressed, or as it is chosen. Reading it then goes on
 * while the screen is drawn for the note, rather than after: the editor's
 * acquireDoc, which comes once the note pane is drawn (the note before taken
 * down, the pane's header, its menus), takes it up as it is, or as it comes.
 * One nobody takes up (a row pressed to drag it, say) is let go of after
 * WARM_MS. One that cannot be read (a locked note the vault cannot open) is
 * left: the editor says so, if it is opened.
 */
export function warmDoc(noteId: string): void {
  if (handles.has(noteId) || opening.has(noteId)) return;
  const pending = openHandle(noteId).finally(() => opening.delete(noteId));
  opening.set(noteId, pending);
  pending.then(
    (handle) => {
      setTimeout(() => {
        if (handle.refs === 0 && handles.get(noteId) === handle) void closeUnheld(handle);
      }, WARM_MS);
    },
    () => {},
  );
}

export function openDoc(noteId: string): Y.Doc | undefined {
  return handles.get(noteId)?.doc;
}

/**
 * Makes an edit in the note's document as storage holds it, under an id of
 * its own, and stores it as made there; the document open here (or one
 * opened for it) takes it in as it does what comes from elsewhere. Made on
 * the note as every device reads it, not on the document open here.
 * False, and nothing stored, when the note cannot be read now.
 */
export async function editFromStorage(
  noteId: string,
  edit: (doc: Y.Doc) => void,
): Promise<boolean> {
  await flushDoc(noteId);
  const doc = new Y.Doc();
  let update: Uint8Array;
  try {
    const note = await db().notes.get(noteId);
    if (!note) return false;
    if (await hydrate(noteId, note, doc)) return false;
    const before = Y.encodeStateVector(doc);
    edit(doc);
    update = Y.encodeStateAsUpdate(doc, before);
  } finally {
    doc.destroy();
  }
  const live = await acquireDoc(noteId);
  try {
    const handle = handles.get(noteId);
    // Open from before the vault was, not read again yet: what the edit is made on is not in it.
    if (!handle || handle.withoutKey) return false;
    // Stored after what was made here before it, and before what is made after.
    handle.buffer.push(update);
    Y.applyUpdate(live, update, ORIGIN.remote);
    announce(noteId);
    await flushDoc(noteId);
  } finally {
    await releaseDoc(noteId);
  }
  return true;
}

/** Whether a locked note open here shows the file. */
export async function openLockedNoteShows(attachmentId: string): Promise<boolean> {
  for (const handle of [...handles.values()]) {
    if (!(await db().notes.get(handle.noteId))?.locked) continue;
    if (attachmentRefs(handle.doc).includes(attachmentId)) return true;
  }
  return false;
}

/** Whether the note's open document was read without its key: its sealed parts are not in it yet. */
export function openWithoutKey(noteId: string): boolean {
  return handles.get(noteId)?.withoutKey === true;
}

/** Applies an update that arrived from another device. */
export function applyRemote(noteId: string, update: Uint8Array): void {
  const handle = handles.get(noteId);
  if (!handle) return;
  Y.applyUpdate(handle.doc, update, ORIGIN.remote);
  announce(noteId);
}

/**
 * Forces a reload after a lock, an unlock, or a snapshot replacement. Edits
 * go on being recorded and saved throughout, those made while the stored
 * version is read included: they are written under whatever key the note has
 * by then, and what is read back only adds to the document.
 */
export async function reloadDoc(
  noteId: string,
  { fromPeer = false }: { fromPeer?: boolean } = {},
): Promise<void> {
  // Being locked here: read again, in every window, once the lock lets go
  // of it (sealing-hold).
  if ((await sealingSince(noteId)) !== undefined) return;
  // This device's other windows with it open read it again too (see peers.ts).
  if (!fromPeer) tellPeers({ kind: "reload", noteId });
  const handle = handles.get(noteId);
  if (!handle) return;
  const fresh = new Y.Doc();
  try {
    const note = await db().notes.get(noteId);
    const withoutKey = await hydrate(noteId, note, fresh);
    // Closed meanwhile: nobody is showing it any more.
    if (handles.get(noteId) !== handle) return;
    // Replace contents in place so open editors keep their binding.
    Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(fresh), ORIGIN.remote);
    // Locked under a new key: what is written here from now on, under an id
    // the server has not seen (see writeUnseen).
    if (note?.locked && note.keyEpoch !== handle.keyEpoch)
      writeUnseen(handle.doc, noteId, note.keyEpoch);
    handle.keyEpoch = note?.keyEpoch ?? handle.keyEpoch;
    handle.withoutKey = withoutKey;
  } finally {
    fresh.destroy();
  }
  announce(noteId);
}

/**
 * Rewrites an open note's body as opening it would have (migrateIfWhole),
 * for a body that reached this device only after the note was opened: on a
 * device still fetching bodies, or one that was behind. The engine calls
 * this once what arrived is stored, in the open document, and counted in
 * how far this device's copy reaches.
 *
 * It is the open document that is looked at, not what storage holds: a
 * rewrite made here and not saved yet is in the one and not in the other,
 * and is not made again.
 */
export async function migrateOpenDoc(noteId: string): Promise<void> {
  const handle = handles.get(noteId);
  if (!handle) return;
  const database = db();
  const [note, body] = await Promise.all([database.notes.get(noteId), database.bodies.get(noteId)]);
  // Closed meanwhile: nobody is showing it any more.
  if (handles.get(noteId) !== handle) return;
  migrateIfWhole(handle.doc, note, body);
}

/**
 * Writes an open note's waiting edits now, rather than after the usual short
 * wait: for an edit something else is about to read back from storage.
 */
export async function flushDoc(noteId: string): Promise<void> {
  const handle = handles.get(noteId);
  if (!handle) return;
  await flush(handle);
  await writeDuePreview(handle);
}

/** Flushes every open document, its first line with it, for example before the tab goes away. */
export async function flushAll(): Promise<void> {
  await Promise.all(
    [...handles.values()].map(async (handle) => {
      await flush(handle);
      await writeDuePreview(handle);
    }),
  );
}

// Buffered edits to a locked note are written encrypted, so they have to be
// saved before the vault drops its key, not after. That includes writes some
// other flush already started: they still need the key to finish.
vault.onBeforeClose({
  save: async () => {
    await flushAll();
    await Promise.allSettled([...writesInFlight]);
  },
  pending: hasUnsavedEdits,
});

// A document held open while the vault was closed, built without its
// sealed parts, is read again in place once it opens: nobody held is built
// again as it is next taken up (acquireDoc). This window's alone: the
// vault is opened in each window by itself.
vault.subscribe((unlocked) => {
  if (!unlocked) return;
  for (const handle of handles.values()) {
    if (handle.withoutKey && handle.refs > 0) void reloadDoc(handle.noteId, { fromPeer: true });
  }
});

/**
 * Before this tab writes to a locked note's record in its open document:
 * the document is given an id to write under that the server has never
 * seen, once for the note's epoch. One it has seen, from edits sent while
 * the note was plain, it could have sent deletes ahead for, to take out
 * what is written under it later (see vault/sealed-record). A document
 * not held open was made for one use, under an id of its own.
 */
export function writeUnseen(doc: Y.Doc, noteId: string, epoch: number): void {
  const handle = handles.get(noteId);
  if (!handle || handle.doc !== doc || handle.unseenAt === epoch) return;
  doc.clientID = crypto.getRandomValues(new Uint32Array(1))[0]!;
  handle.unseenAt = epoch;
}

/**
 * Builds a document from storage without keeping it open. Used by locking,
 * compaction and search indexing.
 */
export async function withDetachedDoc<T>(
  noteId: string,
  fn: (doc: Y.Doc) => Promise<T> | T,
): Promise<T> {
  const live = handles.get(noteId);
  if (live) return fn(live.doc);
  const doc = new Y.Doc();
  try {
    const note = await db().notes.get(noteId);
    await hydrate(noteId, note, doc);
    return await fn(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * The note as storage holds it, with what a document open here has on top.
 * Not the open document alone: one open in this tab is not given what
 * another tab of this device wrote (applyBatch takes that for this device's
 * own echo), so it can lack a change the server has, a file put in place of
 * another say. For telling the server what a note uses.
 */
export async function withStoredDoc<T>(
  noteId: string,
  fn: (doc: Y.Doc) => Promise<T> | T,
): Promise<T> {
  const doc = new Y.Doc();
  try {
    const note = await db().notes.get(noteId);
    await hydrate(noteId, note, doc);
    const live = handles.get(noteId);
    if (live) Y.applyUpdate(doc, Y.encodeStateAsUpdate(live.doc));
    return await fn(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * The note as the server has it, without what this device has yet to send:
 * as it was before the edits now going out (see lib/sync/versions).
 */
export async function withSentDoc<T>(
  noteId: string,
  fn: (doc: Y.Doc) => Promise<T> | T,
): Promise<T> {
  return withDocFromStorage(noteId, fn, (update) => update.pushed !== 1);
}

/**
 * The note as storage holds it, without the stored edits `skip` picks, and
 * never the document open here: what the editor has not stored yet is
 * stored, and sent, on its own. For sending again the edits the server
 * refused for their key epoch (lib/sync/engine).
 */
export async function withDocFromStorage<T>(
  noteId: string,
  fn: (doc: Y.Doc) => Promise<T> | T,
  skip?: (update: LocalUpdate) => boolean,
): Promise<T> {
  const doc = new Y.Doc();
  try {
    const note = await db().notes.get(noteId);
    await hydrate(noteId, note, doc, { skip });
    return await fn(doc);
  } finally {
    doc.destroy();
  }
}

export { toBytes };
