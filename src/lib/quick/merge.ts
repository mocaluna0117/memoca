"use client";

import * as Y from "yjs";
import { db } from "@/lib/db";
import {
  appendQuickBodies,
  appendQuickBody,
  imageCount,
  imagesInPlace,
  removeBlocks,
} from "@/lib/quick/body";
import { closeTab, loadTabs, restoreTab, showTab } from "@/lib/quick/draft";
import { readSaved } from "@/lib/quick/tabs";
import { wholeBody } from "@/lib/quick/todo";
import { TODO_TAB_ID } from "@/lib/quick/todo-id";
import type { SyncEngine } from "@/lib/sync/engine";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * Quick note tabs put together: what the chosen tabs hold goes at the end of
 * the one shown, in the order the tabs are, and the chosen tabs close.
 *
 * All or nothing. Each chosen tab is read and copied apart first, and the
 * copy checked against it (its words, and each of its images with its
 * reference); only then is the tab shown written, in one change, and stored,
 * and only then are the others closed. A tab not ready (see
 * {@link MergeRefusal}) stops it all, with nothing written or closed.
 *
 * A tab closed goes to the trash, as one closed by its × does, where the
 * trash page does not show it: 元に戻す (see {@link undoMerge}) is the way
 * back. Its images stay its note's files, which the server keeps while a
 * note shows them (convex/trash.ts purgeNote), as it does for a quick note
 * saved. What is added counts as written here (lib/quick/written-here): the
 * person put it there, and it is shown to them as it is.
 */

/** How long after it was last written in a tab is left out: it may be being written in elsewhere, not all of it stored yet. */
export const WRITING_MS = 10_000;

/**
 * Why a tab cannot be put into another now: its note is locked (the quick
 * note asks about it, or the repair pass sees to it); not all of it is here
 * yet; it was written in a moment ago; or an image of it is still going up,
 * or not in place.
 */
export type MergeRefusal = "locked" | "incomplete" | "writing" | "uploading";

/** Why the tab shown cannot have others put into it: the Todo's, or one whose note is locked. */
export type MergeIntoRefusal = "todo" | "locked";

/** Whether the note a tab was saved to is locked now. */
async function savedToLocked(tabId: string): Promise<boolean> {
  const saved = await withDetachedDoc(tabId, readSaved).catch(() => null);
  if (!saved) return false;
  const note = await db().notes.get(saved.noteId);
  return Boolean(note?.locked && !note.purged);
}

/** Why the tab shown cannot have others put into it, or null. */
export async function cannotMergeInto(tabId: string): Promise<MergeIntoRefusal | null> {
  if (tabId === TODO_TAB_ID) return "todo";
  return (await savedToLocked(tabId)) ? "locked" : null;
}

/** Why a tab cannot be put into another now, or null: as this device has it. */
export async function cannotMerge(tabId: string, now = Date.now()): Promise<MergeRefusal | null> {
  const database = db();
  const [note, body] = await Promise.all([database.notes.get(tabId), database.bodies.get(tabId)]);
  // Opened a moment ago, its note not made yet: nothing in it.
  if (!note) return null;
  if (note.purged || note.deletedAt !== null) return "incomplete";
  if (
    (note.lastUpdateSeq > 0 || note.snapshotSeq > 0) &&
    (!body || body.keyEpoch !== note.keyEpoch || body.throughSeq < note.lastUpdateSeq)
  ) {
    return "incomplete";
  }
  if (now - Math.max(note.updatedAt, body?.updatedAt ?? 0) < WRITING_MS) return "writing";
  const [going, reserved] = await Promise.all([
    database.pendingUploads.where("noteId").equals(tabId).count(),
    database.attachments
      .where("noteId")
      .equals(tabId)
      .filter((file) => file.deletedAt === null && file.status !== "committed")
      .count(),
  ]);
  if (going + reserved > 0) return "uploading";
  // Read once: the note it was saved to, and its images.
  const read = await withDetachedDoc(tabId, (doc) => ({
    saved: readSaved(doc),
    inPlace: imagesInPlace(doc),
  })).catch(() => null);
  if (!read) return "incomplete";
  if (read.saved) {
    const saved = await database.notes.get(read.saved.noteId);
    if (saved?.locked && !saved.purged) return "locked";
  }
  return read.inPlace ? null : "uploading";
}

/** What was put together, to undo it: the tab shown, the tabs closed (each where it was), and the blocks added. */
export type Merged = { into: string; tabs: { id: string; at: number }[]; added: string[] };

export type MergeResult =
  | { kind: "merged"; merged: Merged }
  | { kind: "refused"; tabId: string; why: MergeRefusal }
  | { kind: "intoRefused"; why: MergeIntoRefusal };

/** Whether a copy holds what its tab does: the same words, and the same images, each with its reference. */
function copiedWhole(from: Y.Doc, copy: Y.Doc): boolean {
  const words = (doc: Y.Doc) => extractText(doc, Number.POSITIVE_INFINITY).trim();
  const refs = (doc: Y.Doc) => [...attachmentRefs(doc)].sort().join(" ");
  return (
    words(from) === words(copy) &&
    imageCount(from) === imageCount(copy) &&
    refs(from) === refs(copy)
  );
}

/**
 * Puts the tabs `from` (in the order given: the tabs') into the tab `into`,
 * and closes them. Each is fetched whole first, online; then all are
 * checked again, as they are now.
 */
export async function mergeTabs(
  userKey: string,
  into: string,
  from: readonly string[],
  engine: () => SyncEngine | null,
): Promise<MergeResult> {
  const chosen = from.filter((id) => id !== into && id !== TODO_TAB_ID);
  await Promise.all([into, ...chosen].map((id) => wholeBody(id, engine)));

  const intoRefusal = await cannotMergeInto(into);
  if (intoRefusal) return { kind: "intoRefused", why: intoRefusal };
  const now = Date.now();
  for (const id of chosen) {
    const why = await cannotMerge(id, now);
    if (why) return { kind: "refused", tabId: id, why };
  }

  // Each copied apart, and checked, before anything is written.
  const copies: Y.Doc[] = [];
  for (const id of chosen) {
    const copy = new Y.Doc();
    const whole = await withDetachedDoc(id, (doc) => {
      appendQuickBody(doc, copy);
      return copiedWhole(doc, copy);
    }).catch(() => false);
    if (!whole) return { kind: "refused", tabId: id, why: "uploading" };
    copies.push(copy);
  }

  const kept = (await loadTabs(userKey)).ids;
  const doc = await acquireDoc(into);
  let added: string[];
  try {
    added = appendQuickBodies(copies, doc);
    // Stored before any tab closes: never neither here nor there.
    await flushDoc(into);
  } finally {
    await releaseDoc(into);
  }
  const tabs = chosen.map((id) => ({ id, at: kept.indexOf(id) }));
  for (const { id } of tabs) await closeTab(userKey, id);
  // Closing may have shown another: the one written into stays shown.
  await showTab(userKey, into);
  return { kind: "merged", merged: { into, tabs, added } };
}

/** 元に戻す: the blocks added taken out of the tab shown (those still there), and the tabs closed put back where they were. */
export async function undoMerge(userKey: string, merged: Merged): Promise<void> {
  const doc = await acquireDoc(merged.into);
  try {
    removeBlocks(doc, merged.added);
    await flushDoc(merged.into);
  } finally {
    await releaseDoc(merged.into);
  }
  for (const { id, at } of [...merged.tabs].sort((a, b) => a.at - b.at)) {
    await restoreTab(userKey, id, at);
  }
  await showTab(userKey, merged.into);
}
