import Dexie, { type Table } from "dexie";
import type { Attachment, Folder, Note, Sealed } from "@/lib/types";
import { forgetAccountCaches } from "./caches";
import { forgetPlaces } from "@/lib/note-place";
import { forgetSearchHistory } from "@/lib/search/history";

/** A Yjs update waiting to be merged or sent. */
export type LocalUpdate = {
  localId?: number;
  noteId: string;
  /** Server sequence once acknowledged; null while it is still local-only. */
  seq: number | null;
  opId: string;
  keyEpoch: number;
  /** Plaintext locally unless the note is locked, in which case ciphertext. */
  data: Uint8Array;
  iv?: Uint8Array;
  pushed: 0 | 1;
  createdAt: number;
  /** Held here, unsealed, when a lock from elsewhere reached this device: the note's epoch after it (see hydrate). */
  beforeLock?: number;
};

export type LocalSnapshot = {
  noteId: string;
  data: Uint8Array;
  iv?: Uint8Array;
  keyEpoch: number;
  /** How far into the server's update stream this snapshot already reaches. */
  throughSeq: number;
  /** As LocalUpdate's. */
  beforeLock?: number;
};

/** What the local Yjs document currently contains, per note. */
export type BodyState = {
  noteId: string;
  throughSeq: number;
  keyEpoch: number;
  /** Extracted plain text, used by search. Absent for locked notes. */
  text: string | null;
  /**
   * The notes its text links to (lib/note-links), for each note's list of
   * those that link to it. Absent for locked notes, and until the text is
   * next taken from the note.
   */
  links?: string[];
  /**
   * Katakana reading of the title and text, so a note written in kanji can be
   * found by typing how it sounds. Undefined until the reading dictionary has
   * been downloaded, and cleared whenever the source changes.
   */
  reading?: string | null;
  updatedAt: number;
};

export type OutboxEntry = {
  opId: string;
  /** Mirrors the server operation union. */
  payload: unknown;
  entityId: string;
  kind: string;
  createdAt: number;
  attempts: number;
  lastError?: string;
  /**
   * Set aside, when: the server threw on it a few times, or said it was too
   * large to store. Not sent with the rounds; only on request (the sync
   * engine's retryStuck), and not counted among those waiting.
   */
  stuck?: number;
  /**
   * Refused for want of room: kept, and not sent again before this. Only an
   * edit to a note's text is held so, as dropping it would lose what was
   * written.
   */
  retryAt?: number;
};

export type PendingUpload = {
  attachmentId: string;
  noteId: string;
  blob: Blob;
  /**
   * Up on the server under this, its commit (commitOpId) queued: the row
   * stays, file and all, until the server has taken the commit (see
   * lib/media/attachments commitAccepted). Let go of before then, a commit
   * refused (the reservation run out, an hour on) would leave the note
   * pointing at a file that never was, with no copy to send again.
   */
  storageId?: string;
  uploadedAt?: number;
  commitOpId?: string;
  /**
   * Tries that could not get it up (the network too slow for it, say), and
   * when it is tried again: longer each time. Not counted offline.
   */
  failures?: number;
  retryAt?: number;
  mime: string;
  name: string;
  width: number | null;
  height: number | null;
  category: "image" | "video" | "other";
  locked: boolean;
  wrappedKey?: Sealed;
  contentIv?: ArrayBuffer;
  metaSealed?: Sealed;
  /**
   * The file this is a copy of, for a note given its own copy of a file
   * another note uploaded (see relock-copies.ts). If the server refuses the
   * copy, the note is pointed back at this one rather than at nothing.
   */
  copyOf?: string;
  /**
   * A copy made for a lock still under way: not sent until the note is
   * locked, and taken back if the lock does not go through.
   */
  heldForLock?: boolean;
  /**
   * The server has reserved room for it: counted there from then on, so no
   * longer as waiting here (see queuedBytes).
   */
  reserved?: boolean;
  createdAt: number;
};

export type CachedBlob = {
  attachmentId: string;
  blob: Blob;
  bytes: number;
  /**
   * When it was kept. Not written again when it is used: writing a row with
   * a file again can lose the file in WebKit (see inMemory in
   * lib/media/attachments.ts), so the cache lets the oldest kept go first.
   */
  lastUsed: number;
};

export type MetaRow = {
  key: string;
  value: unknown;
};

/**
 * The device's own copy of everything. It is the source the UI reads from, so
 * the app renders and accepts edits with no network at all; the sync engine
 * reconciles it with Convex in the background.
 */
export class MemocaDb extends Dexie {
  folders!: Table<Folder, string>;
  notes!: Table<Note, string>;
  updates!: Table<LocalUpdate, number>;
  snapshots!: Table<LocalSnapshot, string>;
  bodies!: Table<BodyState, string>;
  attachments!: Table<Attachment, string>;
  pendingUploads!: Table<PendingUpload, string>;
  blobs!: Table<CachedBlob, string>;
  outbox!: Table<OutboxEntry, string>;
  meta!: Table<MetaRow, string>;

  constructor(name = "memoca") {
    super(name);
    this.version(1).stores({
      folders: "folderId, parentId, deletedAt, system, seq",
      notes: "noteId, folderId, deletedAt, updatedAt, locked, kind, seq",
      updates: "++localId, noteId, opId, [noteId+pushed], pushed, seq",
      snapshots: "noteId",
      bodies: "noteId",
      attachments: "attachmentId, noteId, status",
      pendingUploads: "attachmentId, noteId",
      blobs: "attachmentId, lastUsed",
      outbox: "opId, createdAt, kind",
      meta: "key",
    });
    // The notes each body links to (lib/note-links), for a note's list of
    // those that link to it: read by the index, not by reading every body.
    this.version(2).stores({
      bodies: "noteId, *links",
    });
    // The days' notes' folder (今日のメモ, since taken out of the app): any
    // other folder now, as the server has it too.
    this.version(3).upgrade((tx) =>
      tx
        .table("folders")
        .toCollection()
        .modify((folder: { system: string | null }) => {
          if (folder.system === "journal") folder.system = null;
        }),
    );
  }
}

let instance: MemocaDb | null = null;

export function db(): MemocaDb {
  if (!instance) instance = new MemocaDb();
  return instance;
}

/**
 * Local data is per account. Signing in as someone else on a shared browser
 * must not surface the previous person's notes.
 *
 * The service worker's copies of the account's pages and files are part of
 * it, so they go here too rather than beside each caller: whatever makes the
 * device forget an account (signing out, deleting it, another one signing
 * in) must forget those as well, or a page with the account's token, or with
 * what was shared into the quick note, stays readable offline.
 */
export async function resetLocalData(): Promise<void> {
  await forgetAccountCaches();
  forgetPlaces();
  forgetSearchHistory();
  const database = db();
  await database.transaction(
    "rw",
    [
      database.folders,
      database.notes,
      database.updates,
      database.snapshots,
      database.bodies,
      database.attachments,
      database.pendingUploads,
      database.blobs,
      database.outbox,
      database.meta,
    ],
    async () => {
      await Promise.all([
        database.folders.clear(),
        database.notes.clear(),
        database.updates.clear(),
        database.snapshots.clear(),
        database.bodies.clear(),
        database.attachments.clear(),
        database.pendingUploads.clear(),
        database.blobs.clear(),
        database.outbox.clear(),
        database.meta.clear(),
      ]);
    },
  );
}

export async function getMeta<T>(key: string, fallback: T): Promise<T> {
  const row = await db().meta.get(key);
  return row === undefined ? fallback : (row.value as T);
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await db().meta.put({ key, value });
}
