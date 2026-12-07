"use client";

import type * as Y from "yjs";
import { db } from "@/lib/db";
import { deviceId } from "@/lib/db/meta";
import type { Stamp } from "@/lib/types";
import { quickKey } from "@/lib/quick/body";
import { readSaved } from "@/lib/quick/tabs";
import { isQuickTab } from "@/lib/quick/todo-id";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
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
 * quickKey) with the files it showed. A tab is opened again where all of
 * these hold, on whichever device sees it first:
 *
 * - it is in the trash, by that same stamp;
 * - all of its body is here (a part still to come is no change);
 * - what its body says, or the files it shows, are not what was marked;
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
  /** What its body said (quickKey). */
  key: string;
  /** The files it showed, by their references, sorted, one string. */
  refs: string;
};

/** What a tab's body says, and the files it shows: what the mark keeps. */
function contentOf(doc: Y.Doc): { key: string; refs: string } {
  return { key: quickKey(doc), refs: [...attachmentRefs(doc)].sort().join(" ") };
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

/** Whether a tab in the trash is to be opened again (see above), as this device has it now. */
async function toReopen(tabId: string): Promise<Stamp | null> {
  const database = db();
  const note = await database.notes.get(tabId);
  if (!note || note.purged || note.deletedAt === null) return null;
  if (!(await bodyHere(tabId))) return null;
  const read = await withDetachedDoc(tabId, (doc) => ({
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
