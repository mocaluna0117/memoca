"use client";

import { uuidv7 } from "uuidv7";
import { db, getMeta, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import { between } from "@/lib/sortkey";
import { byPinPlace, placeAt } from "@/lib/note-order";
import type { Folder, Note, Stamp } from "@/lib/types";
import { stamp } from "./clock";
import { enqueue } from "./outbox";
import { sealingSince, untilSealed } from "./sealing-hold";
import { subtreeIds } from "@/lib/tree";
import { coveringFolderOf, lockCoverage, needsLock } from "@/lib/vault/model";
import { intendLocks } from "@/lib/vault/lock-intents";
import { duplicateRenames, freeTitle, isNamed, titleKey } from "@/lib/note-titles";

/**
 * Every user action writes to the local database first and queues the server
 * operation second. The interface therefore behaves identically online and
 * offline, and the queue is the only thing that has to wait for a network.
 */

async function now(): Promise<{ ts: Stamp; device: string }> {
  const device = await deviceId();
  return { ts: stamp(device), device };
}

const zero = (d: string): Stamp => ({ t: 0, d });

/**
 * A key after every sibling's: where a folder made in a folder, or moved
 * into one, goes. At the top level, folders and the notes kept there (in
 * the sidebar, in no folder) are one order, so after both.
 */
async function siblingKeyAfterLast(
  kind: "folders" | "notes",
  parent: string | null,
): Promise<string> {
  // Those in the trash among them: one put back has the key it had, and a
  // new one given a key after the last not in the trash was given that very
  // key. Two with one key cannot be placed between (a drop there, or
  // Alt+↑, did nothing).
  const keys =
    parent === null
      ? [...(await siblingKeys("folders", null, true)), ...(await siblingKeys("notes", null, true))].sort()
      : await siblingKeys(kind, parent, true);
  return between(keys.at(-1) ?? null, null);
}

/**
 * The sort keys of everything at the top level, in order: the folders (but
 * Inbox, which is shown first whatever its key) and the notes in no folder,
 * which the sidebar shows among them.
 */
export async function topLevelKeys(): Promise<string[]> {
  const database = db();
  const folders = await database.folders
    .filter((f) => f.parentId === null && f.system === null && f.deletedAt === null && !f.purged)
    .toArray();
  return [...folders.map((f) => f.sortKey), ...(await siblingKeys("notes", null))].sort();
}

/**
 * A key before every sibling's: where a note made in a folder, or moved into
 * one, goes when its notes are placed by hand, as the newest go first when
 * they are ordered by time.
 */
async function siblingKeyBeforeFirst(parent: string | null): Promise<string> {
  // Before those in the trash too, as above.
  const first = (await siblingKeys("notes", parent, true))[0];
  return between(null, first ?? null);
}

/**
 * The sort keys of a folder's (or the top level's) live rows, in order.
 *
 * IndexedDB cannot index null, so top-level rows are found with a scan rather
 * than through the parent index. At a personal note-taking scale that is a
 * handful of rows, and it avoids inventing a magic "root" parent id that every
 * other query would then have to know about.
 */
async function siblingKeys(
  kind: "folders" | "notes",
  parent: string | null,
  /** Those in the trash too (not those gone for good): for a key no row has. */
  withTrashed = false,
): Promise<string[]> {
  const database = db();
  const rows =
    kind === "folders"
      ? parent === null
        ? await database.folders.filter((f) => f.parentId === null).toArray()
        : await database.folders.where("parentId").equals(parent).toArray()
      : parent === null
        ? await database.notes.filter((n) => n.folderId === null).toArray()
        : await database.notes.where("folderId").equals(parent).toArray();
  return rows
    .filter((r) => (withTrashed || r.deletedAt === null) && !r.purged)
    .map((r) => r.sortKey)
    .sort();
}

/* -------------------------------------------------------------- folders */

export async function createFolder(opts: {
  parentId: string | null;
  name: string;
}): Promise<string> {
  const { ts, device } = await now();
  const folderId = uuidv7();
  const sortKey = await siblingKeyAfterLast("folders", opts.parentId);

  const folder: Folder = {
    folderId,
    parentId: opts.parentId,
    name: opts.name,
    icon: null,
    sortKey,
    locked: false,
    system: null,
    deletedAt: null,
    purged: false,
    ts: { name: ts, place: ts, trash: zero(device), lock: zero(device) },
    seq: 0,
  };
  await db().folders.put(folder);
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: {
      kind: "folder",
      folderId,
      create: { parentId: opts.parentId, sortKey, system: null },
      name: { value: opts.name, icon: null, ts },
      place: { parentId: opts.parentId, sortKey, ts },
    },
  });
  return folderId;
}

/**
 * The folder of templates' id: the same on every device, so that two making
 * it before either has heard of the other's make one folder, not two.
 */
export const TEMPLATES_FOLDER_ID = "templates";

/**
 * The folder whose notes are templates, made if this device has none
 * (`made`). Kept at the top, below Inbox; like Inbox, never trashed,
 * moved or locked.
 */
export async function ensureTemplatesFolder(): Promise<{ folderId: string; made: boolean }> {
  const folderId = TEMPLATES_FOLDER_ID;
  const existing = await db().folders.get(folderId);
  if (existing && !existing.purged) return { folderId, made: false };
  const { ts, device } = await now();
  const name = "テンプレート";
  const sortKey = "a0";
  await db().folders.put({
    folderId,
    parentId: null,
    name,
    icon: null,
    sortKey,
    locked: false,
    system: "templates",
    deletedAt: null,
    purged: false,
    ts: { name: ts, place: ts, trash: zero(device), lock: zero(device) },
    seq: 0,
  });
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: {
      kind: "folder",
      folderId,
      create: { parentId: null, sortKey, system: "templates" },
      name: { value: name, icon: null, ts },
      place: { parentId: null, sortKey, ts },
    },
  });
  return { folderId, made: true };
}

export async function renameFolder(folderId: string, name: string): Promise<void> {
  const database = db();
  const folder = await database.folders.get(folderId);
  if (!folder) return;
  const { ts } = await now();

  // Always in plaintext, locked folder or not: only the notes inside a locked
  // folder are encrypted, and the plaintext name also replaces a name that an
  // earlier version sealed.
  // Its own stamp only (by key path): written with the whole `ts` as read
  // before, a write landing beside this one (a move, say) would put this
  // stamp back as it was. So everywhere below.
  await database.folders.update(folderId, {
    name,
    nameSealed: undefined,
    "ts.name": ts,
  });
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: {
      kind: "folder",
      folderId,
      name: { value: name, icon: folder.icon, ts },
    },
  });
}

export async function moveFolder(
  folderId: string,
  parentId: string | null,
  sortKey?: string,
): Promise<void> {
  const database = db();
  const folder = await database.folders.get(folderId);
  if (!folder || folder.system !== null) return;
  const { ts } = await now();
  const key = sortKey ?? (await siblingKeyAfterLast("folders", parentId));
  const before = await database.folders.toArray();

  await database.folders.update(folderId, {
    parentId,
    sortKey: key,
    "ts.place": ts,
  });
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: { kind: "folder", folderId, place: { parentId, sortKey: key, ts } },
  });
  // The locked notes in it now under another folder's lock, or none: so
  // their sealed records say, once they can be read.
  if (parentId !== folder.parentId) {
    const inside = new Set(subtreeIds(before, folderId));
    const was = lockCoverage(before);
    const now = lockCoverage(before.map((f) => (f.folderId === folderId ? { ...f, parentId } : f)));
    const notes = await database.notes
      .filter((note) => note.locked && !note.purged && note.folderId !== null && inside.has(note.folderId))
      .toArray();
    const moves = notes.flatMap((note) => {
      const from = coveringFolderOf(note, was);
      const to = coveringFolderOf(note, now);
      return from !== null && from !== to
        ? [{ noteId: note.noteId, from, to, epoch: note.keyEpoch }]
        : [];
    });
    if (moves.length > 0) {
      const { queueLockMoves } = await import("@/lib/vault/record-writes");
      await queueLockMoves(moves);
    }
  }
}

/** Pins a folder, shown above its siblings in the sidebar, or unpins it. Not Inbox and its kind. */
export async function setFolderPinned(folderId: string, pinned: boolean): Promise<void> {
  const database = db();
  const folder = await database.folders.get(folderId);
  if (!folder || folder.system !== null || (folder.pinned ?? false) === pinned) return;
  const { ts } = await now();
  await database.folders.update(folderId, { pinned, ts: { ...folder.ts, pin: ts } });
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: { kind: "folder", folderId, pin: { pinned, ts } },
  });
}

export async function setFolderTrashed(
  folderId: string,
  trashed: boolean,
): Promise<void> {
  const database = db();
  const folder = await database.folders.get(folderId);
  if (!folder || folder.system !== null) return;
  const { ts } = await now();
  const deletedAt = trashed ? Date.now() : null;

  await database.folders.update(folderId, {
    deletedAt,
    "ts.trash": ts,
  });
  await enqueue({
    kind: "folder",
    entityId: folderId,
    payload: { kind: "folder", folderId, trash: { deletedAt, ts } },
  });

  // Restoring into a folder that is itself in the trash would leave the item
  // invisible, so it comes back to the root instead.
  if (!trashed && folder.parentId) {
    const parent = await database.folders.get(folderId);
    const ancestorTrashed = await isAncestorTrashed(parent?.parentId ?? null);
    if (ancestorTrashed) await moveFolder(folderId, null);
  }
}

async function isAncestorTrashed(parentId: string | null): Promise<boolean> {
  const database = db();
  let current = parentId;
  for (let depth = 0; current && depth < 64; depth += 1) {
    const folder = await database.folders.get(current);
    if (!folder) return false;
    if (folder.deletedAt !== null) return true;
    current = folder.parentId;
  }
  return false;
}

/* ---------------------------------------------------------------- inbox */

/**
 * The Inbox's folder id, or null before it has reached this device.
 *
 * Inbox is the one place for notes that are not filed anywhere yet. A note is
 * never left with no folder at all: that used to be a second, unnamed kind of
 * "unfiled" that could only be seen under all notes.
 */
export async function inboxFolderId(): Promise<string | null> {
  const inbox = await db().folders.where("system").equals("inbox").first();
  return inbox && !inbox.purged ? inbox.folderId : null;
}

/**
 * Files into Inbox the notes made here for it before this device had it
 * (see createNote), now that it does: those still at the top level where
 * they were made. One moved since, by hand, stays where it was put.
 */
export async function fileAwaitingInbox(): Promise<number> {
  const waiting = await getMeta<string[]>(META.awaitingInbox, []);
  if (waiting.length === 0) return 0;
  const inbox = await inboxFolderId();
  if (!inbox) return 0;
  let filed = 0;
  for (const noteId of waiting) {
    const note = await db().notes.get(noteId);
    if (!note || note.folderId !== null || note.purged) continue;
    await moveNote(noteId, inbox);
    filed += 1;
  }
  await setMeta(META.awaitingInbox, []);
  return filed;
}

/* ---------------------------------------------------------------- notes */

/**
 * Creates a note. Inside a locked folder it is locked from the start: its
 * key, title and every edit are encrypted before anything is stored or sent,
 * so nothing of it ever reaches the server in plaintext. That needs the
 * vault open; with it closed this throws VaultLockedError rather than
 * creating a plaintext note in a locked folder.
 */
export async function createNote(opts: {
  folderId: string | null;
  title?: string;
  kind?: "note" | "quick";
  /**
   * Kept at the top level, in no folder: shown in the sidebar among the
   * folders, after the last of them. Otherwise no folder chosen means Inbox
   * (or, on a device that has not received its Inbox yet, the top level).
   */
  topLevel?: boolean;
  /** Its id, when the caller knows it: the quick note's Todo (lib/quick/todo). A new one otherwise. */
  noteId?: string;
}): Promise<string> {
  const { ts, device } = await now();
  const noteId = opts.noteId ?? uuidv7();
  const folderId = opts.topLevel ? null : (opts.folderId ?? (await inboxFolderId()));
  // For Inbox, which this device has not received yet: filed there once it
  // has (fileAwaitingInbox), not left in the sidebar.
  if (folderId === null && !opts.topLevel) {
    await setMeta(META.awaitingInbox, [...(await getMeta<string[]>(META.awaitingInbox, [])), noteId]);
  }
  const sortKey =
    folderId === null ? await siblingKeyAfterLast("notes", null) : await siblingKeyBeforeFirst(folderId);
  const kind = opts.kind ?? "note";

  const coverage = lockCoverage(await db().folders.toArray());
  if (folderId !== null && coverage.has(folderId)) {
    await createLockedNote({ noteId, folderId, sortKey, kind, title: opts.title ?? "", ts, device });
    // Its sealed record: the folder's lock keeps it locked (vault/sealed-record).
    // Made all the same if it cannot be written: the folder's unlock then asks.
    const { recordLockedBy } = await import("@/lib/vault/record-writes");
    await recordLockedBy(noteId, coverage.get(folderId)!).catch(() => undefined);
    return noteId;
  }
  // A name of its own in its folder (lib/note-titles).
  const title = opts.title?.trim() ? freeTitle(opts.title, await namesIn(folderId)) : (opts.title ?? "");

  const note: Note = {
    noteId,
    folderId,
    kind,
    title,
    preview: null,
    pinned: false,
    sortKey,
    locked: false,
    keyEpoch: 0,
    deletedAt: null,
    purged: false,
    lastUpdateSeq: 0,
    snapshotSeq: 0,
    ts: {
      title: ts,
      preview: zero(device),
      place: ts,
      pin: zero(device),
      trash: zero(device),
      lock: zero(device),
    },
    seq: 0,
    updatedAt: Date.now(),
  };
  await db().notes.put(note);
  await db().bodies.put({
    noteId,
    throughSeq: 0,
    keyEpoch: 0,
    text: "",
    updatedAt: Date.now(),
  });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: {
      kind: "note",
      noteId,
      create: { noteKind: kind, folderId, sortKey },
      title: { value: title, preview: null, ts },
      place: { folderId, sortKey, ts },
    },
  });
  return noteId;
}

async function createLockedNote(args: {
  noteId: string;
  folderId: string;
  sortKey: string;
  kind: "note" | "quick";
  title: string;
  ts: Stamp;
  device: string;
}): Promise<string> {
  const { noteId, folderId, sortKey, kind, title, ts, device } = args;
  const { vault } = await import("@/lib/crypto/vault");
  const { seal } = await import("@/lib/crypto/primitives");
  const { ctx } = await import("@/lib/crypto/context");
  const { toArrayBuffer } = await import("@/lib/bytes");
  const epoch = 1;
  // Throws while the vault is closed: never a plaintext note here.
  const { key, wrapped } = await vault.createNoteKey(noteId, epoch);
  const out = await seal(key, new TextEncoder().encode(title), ctx.noteTitle(noteId, epoch));
  const titleSealed = { ct: toArrayBuffer(out.ct), iv: toArrayBuffer(out.iv) };

  const note: Note = {
    noteId,
    folderId,
    kind,
    title: null,
    titleSealed,
    preview: null,
    pinned: false,
    sortKey,
    locked: true,
    keyEpoch: epoch,
    wrappedKey: wrapped,
    lockOrigin: "folder",
    deletedAt: null,
    purged: false,
    lastUpdateSeq: 0,
    snapshotSeq: 0,
    ts: {
      title: ts,
      preview: zero(device),
      place: ts,
      pin: zero(device),
      trash: zero(device),
      lock: ts,
    },
    seq: 0,
    updatedAt: Date.now(),
  };
  await db().notes.put(note);
  await db().bodies.put({ noteId, throughSeq: 0, keyEpoch: epoch, text: null, updatedAt: Date.now() });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: {
      kind: "note",
      noteId,
      create: { noteKind: kind, folderId, sortKey, lock: { keyEpoch: epoch, wrappedKey: wrapped, ts } },
      title: { value: null, sealed: titleSealed, preview: null, ts },
      place: { folderId, sortKey, ts },
    },
  });
  return noteId;
}

/**
 * Renames a note: numbered, if another of its folder's has that name
 * already (lib/note-titles). Not while its title is being typed (`settle`
 * false): the name is settled once the field is left (settleNoteTitle).
 */
export async function renameNote(
  noteId: string,
  title: string,
  { settle = true }: { settle?: boolean } = {},
): Promise<void> {
  await writeTitle(noteId, title);
  if (settle) await settleNoteTitle(noteId);
}

/** The names of a folder's notes (the top level's, for null) held to being its own, but `except`'s. */
async function namesIn(folderId: string | null, except?: string): Promise<Set<string>> {
  const database = db();
  const notes =
    folderId === null
      ? await database.notes.filter((note) => note.folderId === null).toArray()
      : await database.notes.where("folderId").equals(folderId).toArray();
  return new Set(
    notes.filter((note) => note.noteId !== except && isNamed(note)).map((note) => titleKey(note.title!)),
  );
}

/**
 * Gives a note a name of its own in its folder: numbered, if another there
 * has its name (lib/note-titles). After it is renamed, moved, or taken out
 * of the trash: it is the one numbered, not the note that had the name.
 */
export async function settleNoteTitle(noteId: string): Promise<void> {
  const note = await db().notes.get(noteId);
  if (!note || !isNamed(note)) return;
  const title = freeTitle(note.title!, await namesIn(note.folderId, noteId));
  if (titleKey(title) !== titleKey(note.title!)) await writeTitle(noteId, title);
}

/** The note whose title is being typed, if any: left as it is until it is settled. */
let titleBeingTyped: string | null = null;
export function typingTitle(noteId: string | null): void {
  titleBeingTyped = noteId;
}

/**
 * Numbers every name a folder's notes share, the one made first keeping it:
 * those there were before names were held to this, and those two devices
 * gave at once (lib/note-titles). Every device numbers the same ones the
 * same way, so what they write agrees.
 */
export async function settleAllNoteTitles(): Promise<void> {
  const byFolder = new Map<string | null, Note[]>();
  for (const note of await db().notes.toArray()) {
    const group = byFolder.get(note.folderId) ?? [];
    group.push(note);
    byFolder.set(note.folderId, group);
  }
  const typing = new Set(titleBeingTyped ? [titleBeingTyped] : []);
  for (const notes of byFolder.values()) {
    for (const { noteId, title } of duplicateRenames(notes, typing)) await writeTitle(noteId, title);
  }
}

/** Each note's title writes, one after another: one waiting on a lock lands before the next. */
const titleWrites = new Map<string, Promise<void>>();

/** Writes a note's title, as it is given, after any write of it still under way. */
function writeTitle(noteId: string, title: string): Promise<void> {
  const before = titleWrites.get(noteId) ?? Promise.resolve();
  const next = before.then(() => writeTitleNow(noteId, title));
  const settled = next.catch(() => undefined);
  titleWrites.set(noteId, settled);
  void settled.then(() => {
    if (titleWrites.get(noteId) === settled) titleWrites.delete(noteId);
  });
  return next;
}

async function writeTitleNow(noteId: string, title: string): Promise<void> {
  const database = db();
  let note = await database.notes.get(noteId);
  if (!note) return;
  // Being locked here this moment: written once that is through, sealed.
  if (!note.locked && (await sealingSince(noteId)) !== undefined) {
    await untilSealed(noteId);
    note = await database.notes.get(noteId);
    if (!note) return;
  }
  const { ts } = await now();

  if (note.locked) {
    const { vault } = await import("@/lib/crypto/vault");
    const { seal } = await import("@/lib/crypto/primitives");
    const { ctx } = await import("@/lib/crypto/context");
    const { toArrayBuffer } = await import("@/lib/bytes");
    if (!note.wrappedKey || !vault.isUnlocked) return;
    const key = await vault.noteKey(noteId, note.keyEpoch, note.wrappedKey);
    const out = await seal(
      key,
      new TextEncoder().encode(title),
      ctx.noteTitle(noteId, note.keyEpoch),
    );
    const sealed = { ct: toArrayBuffer(out.ct), iv: toArrayBuffer(out.iv) };
    await database.notes.update(noteId, {
      titleSealed: sealed,
      "ts.title": ts,
    });
    await enqueue({
      kind: "note",
      entityId: noteId,
      payload: {
        kind: "note",
        noteId,
        title: { value: null, sealed, preview: null, ts },
      },
    });
    return;
  }

  await database.notes.update(noteId, { title, "ts.title": ts });
  // The stored reading covers the title too, so it is now stale. Clearing it
  // is enough: the background pass recomputes anything missing.
  await database.bodies.update(noteId, { reading: undefined });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: {
      kind: "note",
      noteId,
      title: { value: title, preview: note.preview, ts },
    },
  });
}

export async function moveNote(
  noteId: string,
  folderId: string | null,
  sortKey?: string,
): Promise<void> {
  const database = db();
  const note = await database.notes.get(noteId);
  if (!note) return;
  // No folder: the top level, in the sidebar, after what is there.
  const target = folderId;
  if (note.folderId === target && sortKey === undefined) return;
  const { ts } = await now();
  const key =
    sortKey ?? (target === null ? await siblingKeyAfterLast("notes", null) : await siblingKeyBeforeFirst(target));

  await database.notes.update(noteId, {
    folderId: target,
    sortKey: key,
    "ts.place": ts,
  });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: { kind: "note", noteId, place: { folderId: target, sortKey: key, ts } },
  });
  // Locked, from under one folder's lock: so its sealed record says.
  if (note.locked && note.folderId !== target) {
    const coverage = lockCoverage(await database.folders.toArray());
    const from = coveringFolderOf(note, coverage);
    const to = target !== null ? (coverage.get(target) ?? null) : null;
    if (from !== null && from !== to) {
      const { queueLockMoves } = await import("@/lib/vault/record-writes");
      await queueLockMoves([{ noteId, from, to, epoch: note.keyEpoch, person: true }]);
    }
  }
  // Into another folder, with a name one there has: numbered.
  if (note.folderId !== target) await settleNoteTitle(noteId);
  // A plaintext note moved under a lock from here: locked by the repair pass
  // if it is not locked now (the moves that lock first have locked it).
  if (note.folderId !== target && !note.locked) {
    const moved = await database.notes.get(noteId);
    const coverage = lockCoverage(await database.folders.toArray());
    if (moved && needsLock(moved, coverage)) {
      // For the lock of the folder the person moved it under.
      await intendLocks([noteId], coveringFolderOf(moved, coverage));
    }
  }
}

/**
 * Writes a note's pin, and (`key`) its place among the pinned: each on its
 * own stamp, so that a place written for it never decides it is pinned.
 */
async function writePin(
  noteId: string,
  change: { pinned?: boolean; key?: string },
): Promise<void> {
  const note = await db().notes.get(noteId);
  if (!note) return;
  const { ts } = await now();
  await db().notes.update(noteId, {
    ...(change.pinned === undefined ? {} : { pinned: change.pinned, "ts.pin": ts }),
    ...(change.key === undefined ? {} : { pinKey: change.key, "ts.pinPlace": ts }),
  });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: {
      kind: "note",
      noteId,
      ...(change.pinned === undefined ? {} : { pin: { pinned: change.pinned, ts } }),
      ...(change.key === undefined ? {} : { pinPlace: { key: change.key, ts } }),
    },
  });
}

/**
 * The pinned notes shown (not in the trash), in their order among the
 * pinned, every one with a place: those pinned before there were places
 * (with none, first) given places in the order they are in, before the
 * first that has one. Those that have one are left as they are.
 */
async function placedPinned(): Promise<Note[]> {
  const pinned = (
    await db()
      .notes.filter((note) => note.pinned && note.deletedAt === null && !note.purged)
      .toArray()
  ).sort(byPinPlace);
  const unplaced = pinned.filter((note) => !note.pinKey);
  if (unplaced.length === 0) return pinned;
  let before = pinned.find((note) => note.pinKey)?.pinKey ?? null;
  const keys = new Map<string, string>();
  for (const note of [...unplaced].reverse()) {
    before = between(null, before);
    keys.set(note.noteId, before);
    await writePin(note.noteId, { key: before });
  }
  return pinned.map((note) => (keys.has(note.noteId) ? { ...note, pinKey: keys.get(note.noteId) } : note));
}

/** Pins a note, first among the pinned, or unpins it. */
export async function setNotePinned(noteId: string, pinned: boolean): Promise<void> {
  await setNotesPinned([noteId], pinned);
}

/**
 * Pins notes (those not pinned yet), first among the pinned, in the order
 * given, or unpins them.
 */
export async function setNotesPinned(noteIds: string[], pinned: boolean): Promise<void> {
  const notes = (await db().notes.bulkGet(noteIds)).filter(
    (note): note is Note => note !== undefined && note.pinned !== pinned,
  );
  if (notes.length === 0) return;
  if (!pinned) {
    for (const note of notes) await writePin(note.noteId, { pinned: false });
    return;
  }
  // Each before the one after it, the first given first of all.
  let after = (await placedPinned())[0]?.pinKey ?? null;
  for (const note of [...notes].reverse()) {
    after = between(null, after);
    await writePin(note.noteId, { pinned: true, key: after });
  }
}

/**
 * Puts a pinned note among the pinned notes `others` of a list (in their
 * order there, itself not one of them) at `index`: between the two it was
 * let go between, by their places as they are now (one may have been
 * placed, or unpinned, on another device meanwhile), as {@link placeAt}
 * does a note among a folder's.
 */
export async function placePinned(noteId: string, others: readonly string[], index: number) {
  const pinned = await placedPinned();
  if (!pinned.some((each) => each.noteId === noteId)) return;
  const still = pinned.filter((each) => each.noteId !== noteId && others.includes(each.noteId));
  const after = others[index];
  const before = others[index - 1];
  let at = after ? still.findIndex((each) => each.noteId === after) : -1;
  if (at < 0) {
    const previous = before ? still.findIndex((each) => each.noteId === before) : -1;
    at = previous >= 0 ? previous + 1 : before ? Math.min(index, still.length) : 0;
  }
  const { key, rekeyed } = placeAt(
    still.map((each) => ({ noteId: each.noteId, sortKey: each.pinKey! })),
    at,
  );
  for (const each of rekeyed) await writePin(each.noteId, { key: each.sortKey });
  await writePin(noteId, { key });
}

export async function setNoteTrashed(noteId: string, trashed: boolean): Promise<void> {
  const database = db();
  const note = await database.notes.get(noteId);
  if (!note) return;
  const { ts } = await now();
  const deletedAt = trashed ? Date.now() : null;

  await database.notes.update(noteId, { deletedAt, "ts.trash": ts });
  await enqueue({
    kind: "note",
    entityId: noteId,
    payload: { kind: "note", noteId, trash: { deletedAt, ts } },
  });
  // Back from the trash, to a folder with one of its name since: numbered.
  if (!trashed) await settleNoteTitle(noteId);

  // Restoring a note whose folder is still in the trash would leave it
  // invisible, so it comes back to Inbox, the home for anything unfiled.
  if (!trashed && note.folderId && (await isAncestorTrashed(note.folderId))) {
    await moveNote(noteId, await inboxFolderId());
  }
}

/** Reorders a note among its siblings after a drag. */
export async function reorderNote(
  noteId: string,
  folderId: string | null,
  before: string | null,
  after: string | null,
): Promise<void> {
  await moveNote(noteId, folderId, between(before, after));
}

export async function reorderFolder(
  folderId: string,
  parentId: string | null,
  before: string | null,
  after: string | null,
): Promise<void> {
  await moveFolder(folderId, parentId, between(before, after));
}
