"use client";

import type * as Y from "yjs";
import { db } from "@/lib/db";
import { deviceId } from "@/lib/db/meta";
import type { Stamp } from "@/lib/types";
import { quickKey } from "@/lib/quick/body";
import { readSaved } from "@/lib/quick/tabs";
import { isQuickTab } from "@/lib/quick/todo-id";
import { acquireDoc, flushDoc, releaseDoc, withSentDoc } from "@/lib/sync/docs";
import { setNoteTrashed } from "@/lib/sync/mutations";
import { attachmentRefs } from "@/lib/sync/ydoc";

/**
 * A quick note tab closed (its ×, saved and closed, thrown away, moved to
 * the Todo, put into another) goes to the trash, out of sight on every
 * device. What it held as it was closed is marked in it: what another
 * device writes in it after that, not seen here as it was closed (typed
 * there while offline, say), opens it again, on every device, rather than
 * going out of sight with it.
 *
 * The mark is kept in the tab's own document, the same on every device,
 * beside its body (never in it): which device closed it, the stamp its
 * trashing was given (closed again, or opened again, the stamp is another
 * and the mark says nothing), and what its body said then (lib/quick/body
 * quickKey) with the files it showed, each as a short digest of it. What
 * the closing device writes in it later (an image it was sending going in
 * place, {@link keepMarkWith}) is marked with it, in the same change. A tab
 * is opened again where all of these hold, on whichever device sees it
 * first:
 *
 * - it is in the trash, by that same stamp;
 * - all of its body is here (a part still to come is no change);
 * - as the server has it (what a device has not sent counts once it has:
 *   one that never goes, refused, opens nothing), what its body says, or
 *   the files it shows, are not what was marked;
 * - it was not saved to a note that is locked now (such a tab is deleted
 *   by the repair pass, lib/quick/locked-tabs: its words are that note's).
 *
 * A tab closed with its body not all here, or by a version before this,
 * has no mark, and stays closed, as tabs always did.
 */

/** The map, in a tab's document, the mark is kept in. */
const CLOSED = "quickClosed";

/** What a tab held as it was closed. */
export type ClosedMark = {
  /** The device that closed it. */
  by: string;
  /** The stamp its trashing was given. */
  trash: Stamp;
  /** What its body said (quickKey), as a digest. */
  key: string;
  /** The files it showed, by their references, sorted, as a digest. */
  refs: string;
};

/**
 * A short digest of a text (64 bits, two 32-bit FNV-1a passes): for telling
 * whether a body is still what it was, not for keeping anything from
 * anyone. Kept whole, a large tab's mark was as large as the tab, too large
 * to send in one change.
 */
export function digest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
    b ^= b >>> 15;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `${hex(a)}${hex(b)}:${text.length}`;
}

/** What a tab's body says, and the files it shows, as digests: what the mark keeps. */
export type TabContent = { key: string; refs: string };

/** What a tab's body says, and the files it shows: what the mark keeps. */
export function contentOf(doc: Y.Doc): TabContent {
  return { key: digest(quickKey(doc)), refs: digest([...attachmentRefs(doc)].sort().join(" ")) };
}

/** The mark a tab was closed with, if it has one. */
export function readClosed(doc: Y.Doc): ClosedMark | null {
  const mark = doc.getMap(CLOSED).get("closed") as ClosedMark | undefined;
  return mark && typeof mark.key === "string" && mark.trash && typeof mark.trash.t === "number"
    ? mark
    : null;
}

const sameStamp = (a: Stamp, b: Stamp) => a.t === b.t && a.d === b.d;

/** Whether all of a note's body is here: every edit its row says the server has (as lib/quick/todo wholeBody waits for). */
export async function bodyHere(noteId: string): Promise<boolean> {
  const database = db();
  const [row, body] = await Promise.all([database.notes.get(noteId), database.bodies.get(noteId)]);
  if (!row) return false;
  if (row.lastUpdateSeq === 0 && row.snapshotSeq === 0) return true;
  return Boolean(body && body.keyEpoch === row.keyEpoch && body.throughSeq >= row.lastUpdateSeq);
}

/**
 * Marks a tab just put in the trash with what it holds now: stored, with
 * what its open document had not stored yet, at once. None for a tab not in
 * the trash, or not all of whose body is here.
 */
export async function markClosed(tabId: string): Promise<void> {
  if (!isQuickTab(tabId)) return;
  const note = await db().notes.get(tabId);
  if (!note || note.purged || note.deletedAt === null) return;
  if (!(await bodyHere(tabId))) return;
  const by = await deviceId();
  const doc = await acquireDoc(tabId);
  try {
    const mark: ClosedMark = { by, trash: note.ts.trash, ...contentOf(doc) };
    doc.getMap(CLOSED).set("closed", mark);
    await flushDoc(tabId);
  } finally {
    await releaseDoc(tabId);
  }
}

/**
 * Writes in a tab, with `write`, and, if this device closed it and it is
 * still closed so, and still holds what it was closed with, its mark as the
 * tab is then, in the same change: what the device that closed it writes
 * after that opens it nowhere. Written in since by another device, the
 * mark is left: that write is to open it.
 */
export async function keepMarkWith(doc: Y.Doc, tabId: string, write: () => void): Promise<void> {
  const [note, by] = await Promise.all([db().notes.get(tabId), deviceId()]);
  doc.transact(() => {
    const mark = readClosed(doc);
    const keep =
      mark !== null &&
      note !== undefined &&
      !note.purged &&
      note.deletedAt !== null &&
      mark.by === by &&
      sameStamp(mark.trash, note.ts.trash) &&
      sameContent(mark, contentOf(doc));
    write();
    if (keep) doc.getMap(CLOSED).set("closed", { ...mark, ...contentOf(doc) });
  });
}

export const sameContent = (mark: TabContent, now: TabContent) =>
  mark.key === now.key && mark.refs === now.refs;

/**
 * Whether a tab in the trash was closed here, as `doc` holds it now (all
 * this device has of it, sent or not): its mark this device's, for the time
 * it went to the trash, and nothing written in it since. What this device
 * holds of such a tab was let go of by the person here.
 */
export function closedHereAsIs(
  doc: Y.Doc,
  note: { deletedAt: number | null; ts: { trash: Stamp } },
  by: string,
): boolean {
  const mark = readClosed(doc);
  return (
    mark !== null &&
    note.deletedAt !== null &&
    mark.by === by &&
    sameStamp(mark.trash, note.ts.trash) &&
    sameContent(mark, contentOf(doc))
  );
}

/** Whether a tab in the trash is to be opened again (see above), as this device has it now. */
async function toReopen(tabId: string): Promise<Stamp | null> {
  const database = db();
  const note = await database.notes.get(tabId);
  if (!note || note.purged || note.deletedAt === null) return null;
  if (!(await bodyHere(tabId))) return null;
  const read = await withSentDoc(tabId, (doc) => ({
    mark: readClosed(doc),
    saved: readSaved(doc),
    ...contentOf(doc),
  })).catch(() => null);
  if (!read?.mark || !sameStamp(read.mark.trash, note.ts.trash)) return null;
  if (read.key === read.mark.key && read.refs === read.mark.refs) return null;
  if (read.saved) {
    const saved = await database.notes.get(read.saved.noteId);
    if (saved?.locked && !saved.purged) return null;
  }
  return note.ts.trash;
}

/**
 * Opens again the tabs among these closed on any device and written in
 * since, as they were not when they were closed (see above): out of the
 * trash, on every device. The tabs opened.
 */
export async function reopenChanged(noteIds: Iterable<string>): Promise<string[]> {
  const reopened: string[] = [];
  for (const tabId of new Set(noteIds)) {
    if (!isQuickTab(tabId)) continue;
    const stamp = await toReopen(tabId).catch(() => null);
    if (!stamp) continue;
    // Not closed again, nor opened, meanwhile.
    const now = await db().notes.get(tabId);
    if (!now || now.purged || now.deletedAt === null || !sameStamp(now.ts.trash, stamp)) continue;
    await setNoteTrashed(tabId, false);
    reopened.push(tabId);
  }
  return reopened;
}
