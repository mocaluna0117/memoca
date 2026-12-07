import * as Y from "yjs";
import { ctx } from "@/lib/crypto/context";
import { IV_BYTES, open, seal } from "@/lib/crypto/primitives";
import { vault } from "@/lib/crypto/vault";
import type { Note } from "@/lib/types";

/**
 * What a locked note's own document says about its lock. Each value is
 * sealed with the note's key at its epoch, for its own entry: whoever can
 * write to the server has no key, so cannot write one that opens, nor move
 * one from another entry or another note.
 *
 * - `by`: what keeps the note locked: "note", locked by hand, or the id of
 *   the folder whose lock covers it. A folder's unlock takes off only the
 *   notes this names that folder for.
 * - `file:<id>`: a file sealed as this note's own. It is shown, and taken
 *   for the note's own, only from a row sealed with the vault: never from a
 *   plain row, nor copied in as another note's.
 *
 * Written by this device as the person locks, adds files to, moves or
 * unlocks around the note, and only while the note is locked. Rebuilt at
 * every lock, under the new key, so nothing written before counts. A note
 * locked before this was kept has none: its folder's unlock asks.
 *
 * An entry that is there and does not open is taken the safe way: `by`
 * keeps the note locked, and a `file:` entry still keeps the file from a
 * plain row.
 *
 * Flat keys in one top-level map, not a map in a map: two devices making the
 * inner map at once would each make their own, and one would be lost.
 */
export const LOCK_RECORD = "lockRecord";
const BY = "by";
const FILE = "file:";

/** A note locked by hand: no folder's unlock takes it off. */
export const BY_HAND = "note";

/** A note's key at the epoch its record is sealed under. */
export type RecordKey = { noteId: string; epoch: number; key: CryptoKey };

/** A value sealed for one entry of a note's record. */
export type SealedEntry = Uint8Array;

const record = (doc: Y.Doc) => doc.getMap<unknown>(LOCK_RECORD);

/** The key a locked note's record is sealed with now. Needs the vault open. */
export async function recordKeyOf(note: Note): Promise<RecordKey> {
  if (!note.locked || !note.wrappedKey) throw new Error("not locked");
  const key = await vault.noteKey(note.noteId, note.keyEpoch, note.wrappedKey);
  return { noteId: note.noteId, epoch: note.keyEpoch, key };
}

async function sealEntry(k: RecordKey, entry: string, value: string): Promise<SealedEntry> {
  const { ct, iv } = await seal(
    k.key,
    new TextEncoder().encode(value),
    ctx.lockRecord(k.noteId, k.epoch, entry),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return out;
}

/** What an entry says, or null if it does not open as this note's, at this epoch, for this entry. */
async function openEntry(k: RecordKey, entry: string, value: unknown): Promise<string | null> {
  if (!ArrayBuffer.isView(value)) return null;
  const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (bytes.length <= IV_BYTES) return null;
  try {
    const plain = await open(
      k.key,
      bytes.slice(IV_BYTES),
      bytes.slice(0, IV_BYTES),
      ctx.lockRecord(k.noteId, k.epoch, entry),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export type LockedBy =
  /** Nothing: locked before records were kept. */
  | { state: "absent" }
  /** Something that does not open: not this lock's, kept locked. */
  | { state: "unreadable" }
  | { state: "said"; by: string };

/** What the note says keeps it locked. */
export async function readLockedBy(doc: Y.Doc, k: RecordKey): Promise<LockedBy> {
  const map = record(doc);
  if (!map.has(BY)) return { state: "absent" };
  const by = await openEntry(k, BY, map.get(BY));
  return by ? { state: "said", by } : { state: "unreadable" };
}

/** `by`, sealed, to write with {@link setLockedBy}. */
export function sealLockedBy(k: RecordKey, by: string): Promise<SealedEntry> {
  return sealEntry(k, BY, by);
}

export function setLockedBy(doc: Y.Doc, by: SealedEntry): void {
  record(doc).set(BY, by);
}

/**
 * What a `file:` entry says of a file the repair pass took for the note's on
 * its row's word alone (an old file, its sealed name and type naming no
 * note: record-writes readAndFill): the note's for keeping it from being
 * copied, never for giving leave to copy it ({@link sealedFilesSaid}).
 */
const ROW_SAID = "row:";

/**
 * The files the note says are its own, sealed: each entry that opens as
 * this note's (on its row's word too), and each there that does not open at
 * all.
 */
export async function sealedFilesIn(doc: Y.Doc, k: RecordKey): Promise<string[]> {
  const entries: [string, unknown][] = [];
  record(doc).forEach((value, key) => {
    if (key.startsWith(FILE)) entries.push([key, value]);
  });
  const found: string[] = [];
  for (const [entry, value] of entries) {
    const said = await openEntry(k, entry, value);
    if (said === null || said === k.noteId || said === ROW_SAID + k.noteId) {
      found.push(entry.slice(FILE.length));
    }
  }
  return found;
}

/**
 * The files the note's record says, sealed, are its own: only entries that
 * open as this note's. One that does not open says nothing (what
 * {@link sealedFilesIn} counts as the note's, to keep from copying, is no
 * word to give leave by).
 */
export async function sealedFilesSaid(doc: Y.Doc, k: RecordKey): Promise<string[]> {
  const entries: [string, unknown][] = [];
  record(doc).forEach((value, key) => {
    if (key.startsWith(FILE)) entries.push([key, value]);
  });
  const found: string[] = [];
  for (const [entry, value] of entries) {
    if ((await openEntry(k, entry, value)) === k.noteId) found.push(entry.slice(FILE.length));
  }
  return found;
}

/**
 * `file:` entries, sealed, to write with {@link addSealedFiles}. `onRowsWord`:
 * for files taken for the note's on their rows' word alone (see ROW_SAID).
 */
export async function sealFiles(
  k: RecordKey,
  attachmentIds: Iterable<string>,
  { onRowsWord = false }: { onRowsWord?: boolean } = {},
): Promise<Map<string, SealedEntry>> {
  const value = onRowsWord ? ROW_SAID + k.noteId : k.noteId;
  const sealed = new Map<string, SealedEntry>();
  for (const id of attachmentIds) {
    if (!sealed.has(id)) sealed.set(id, await sealEntry(k, FILE + id, value));
  }
  return sealed;
}

/**
 * Adds files to those the note says are its own, sealed. Each is written
 * even where it says so already: first in an edit that points the note at
 * them, what follows it in the edit is then not taken in without it, as one
 * device's changes are taken in only in the order they were made.
 */
export function addSealedFiles(doc: Y.Doc, files: Iterable<[string, SealedEntry]>): void {
  const map = record(doc);
  for (const [id, value] of files) map.set(FILE + id, value);
}

/**
 * The record as a lock makes it: whatever was there taken out first, written
 * while the note was plain by anyone who could write to it.
 */
export function writeLockRecord(
  doc: Y.Doc,
  { by, files }: { by: SealedEntry; files: Iterable<[string, SealedEntry]> },
): void {
  doc.transact(() => {
    const map = record(doc);
    for (const key of [...map.keys()]) map.delete(key);
    map.set(BY, by);
    addSealedFiles(doc, files);
  });
}

/*
 * Which locked notes each file was sealed for, as this tab has read it in
 * their documents: what shows a file (which is asked for by its id alone)
 * goes by it. Taken in as a locked note's document is read, and as it
 * changes; let go of once the note is read as a plain one. Only added to
 * while the note is locked, as its record is (a lock writes it afresh).
 * Only a note still locked here is gone by: the record is about its lock.
 */
const owners = new Map<string, Set<string>>();
const ownedBy = new Map<string, Set<string>>();

/** Files a locked note's document says are its own, taken in. */
export function rememberSealedFiles(noteId: string, attachmentIds: Iterable<string>): void {
  for (const id of attachmentIds) {
    let notes = owners.get(id);
    if (!notes) owners.set(id, (notes = new Set()));
    notes.add(noteId);
    let files = ownedBy.get(noteId);
    if (!files) ownedBy.set(noteId, (files = new Set()));
    files.add(id);
  }
}

/** A note read as a plain one: what its document said while it was locked no longer counts. */
export function forgetSealedFiles(noteId: string): void {
  for (const id of ownedBy.get(noteId) ?? []) {
    const notes = owners.get(id);
    notes?.delete(noteId);
    if (notes?.size === 0) owners.delete(id);
  }
  ownedBy.delete(noteId);
}

/** The notes whose documents say this file is their own, sealed. */
export function sealedFileOwners(attachmentId: string): string[] {
  return [...(owners.get(attachmentId) ?? [])];
}

/** For tests. */
export function forgetAllSealedFiles(): void {
  owners.clear();
  ownedBy.clear();
}
