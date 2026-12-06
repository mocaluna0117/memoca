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
import { clockOffset } from "@/lib/sync/clock";
import type { SyncEngine } from "@/lib/sync/engine";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * Quick note tabs put together: what the chosen tabs hold goes at the end of
 * the one shown, in the order the tabs are, and the chosen tabs close.
 *
 * All or nothing, as far as what is written goes. Each chosen tab is read
 * and copied apart first, and the copy checked against it (its words, and
 * each of its images with its reference); only then is the tab shown
 * written, in one change, and stored, and only then are the others closed.
 * A tab not ready (see {@link MergeRefusal}) stops it all, with nothing
 * written or closed. Nothing is ever in neither place: a tab changed after
 * it was copied (another window, another device) is left open, as is one
 * that could not be closed, said so, with 元に戻す for the rest; and
 * 元に戻す puts the tabs back before it takes anything out.
 *
 * A tab closed goes to the trash, as one closed by its × does, where the
 * trash page does not show it: 元に戻す (see {@link undoMerge}) is the way
 * back. Its images stay its note's files, which the server keeps while a
 * note shows them (convex/trash.ts purgeNote), as it does for a quick note
 * saved. What is added counts as written here (lib/quick/written-here): the
 * person put it there, and it is shown to them as it is.
 *
 * A tab saved to a note is not put into another: what it holds is that
 * note's, and a tab follows the note it was saved to (lib/quick/locked-tabs
 * sees to a tab whose note is locked later); in another tab it would not.
 */

/** How long after it was last written in a tab is left out: it may be being written in elsewhere, not all of it stored yet. */
export const WRITING_MS = 10_000;

/**
 * Why a tab cannot be put into another now: the note it was saved to is
 * locked (the quick note asks about it, or the repair pass sees to it), or
 * it was saved to a note at all; not all of it is here yet; it was written
 * in a moment ago; an image of it is still going up, or not in place; or
 * what it holds would not come across whole (a body of a shape this cannot
 * copy).
 */
export type MergeRefusal =
  "locked" | "saved" | "incomplete" | "writing" | "uploading" | "unreadable";

/**
 * Why the tab shown cannot have others put into it: the Todo's; one whose
 * note is locked; one closed meanwhile, or whose note is not made yet; or,
 * holding neither words nor images of its own, one that would be given
 * images only: the tabs are known by their words and their own images, on
 * the other devices too, where it would look empty, and not be shown.
 */
export type MergeIntoRefusal = "todo" | "locked" | "gone" | "empty";

/** Whether the note a tab was saved to is locked now. */
async function savedToLocked(tabId: string): Promise<boolean> {
  const saved = await withDetachedDoc(tabId, readSaved).catch(() => null);
  if (!saved) return false;
  const note = await db().notes.get(saved.noteId);
  return Boolean(note?.locked && !note.purged);
}

/** Whether a tab's note is here, and not closed. */
async function there(tabId: string): Promise<boolean> {
  const note = await db().notes.get(tabId);
  return Boolean(note && !note.purged && note.deletedAt === null);
}

/** Why the tab shown cannot have others put into it, or null. */
export async function cannotMergeInto(tabId: string): Promise<MergeIntoRefusal | null> {
  if (tabId === TODO_TAB_ID) return "todo";
  if (!(await there(tabId))) return "gone";
  return (await savedToLocked(tabId)) ? "locked" : null;
}

/** Whether a tab holds words or files of its own (those the tabs count: see {@link MergeIntoRefusal}). */
async function holdsOwn(tabId: string): Promise<boolean> {
  const words = await withDetachedDoc(tabId, (doc) => wordsOf(doc) !== "").catch(() => false);
  if (words) return true;
  const files = await db()
    .attachments.where("noteId")
    .equals(tabId)
    .filter((file) => file.deletedAt === null)
    .count();
  return files > 0;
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
  // The note's stamp is on the server's clock (sync/docs), the body's on this device's.
  const last = Math.max(note.updatedAt - clockOffset(), body?.updatedAt ?? 0);
  if (now - last < WRITING_MS) return "writing";
  const [going, reserved] = await Promise.all([
    database.pendingUploads.where("noteId").equals(tabId).count(),
    database.attachments
      .where("noteId")
      .equals(tabId)
      .filter((file) => file.deletedAt === null && file.status !== "committed")
      .count(),
  ]);
  if (going + reserved > 0) return "uploading";
  // Read once: the note it was saved to, its images, and whether it copies whole.
  const read = await withDetachedDoc(tabId, (doc) => ({
    saved: readSaved(doc),
    inPlace: imagesInPlace(doc),
    whole: copiedWhole(doc, copyOf(doc)),
  })).catch(() => null);
  if (!read) return "incomplete";
  if (read.saved) {
    const saved = await database.notes.get(read.saved.noteId);
    return saved?.locked && !saved.purged ? "locked" : "saved";
  }
  if (!read.inPlace) return "uploading";
  return read.whole ? null : "unreadable";
}

/**
 * What was put together, to undo it: the tab shown, the tabs closed (each
 * where it was among this device's, -1 for one not), and the blocks added.
 */
export type Merged = { into: string; tabs: { id: string; at: number }[]; added: string[] };

export type MergeResult =
  /** Done: `kept` the tabs put in but left open (changed since they were copied, or not closed). */
  | { kind: "merged"; merged: Merged; kept: string[] }
  | { kind: "refused"; tabId: string; why: MergeRefusal }
  | { kind: "intoRefused"; why: MergeIntoRefusal };

/** A tab's words, whole, without the blank lines it begins or ends in. */
const wordsOf = (doc: Y.Doc) => extractText(doc, Number.POSITIVE_INFINITY).trim();

/** What a tab holds, copied apart as it would be put into another. */
function copyOf(from: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  appendQuickBody(from, copy);
  return copy;
}

/** Whether a copy holds what its tab does: the same words, and the same images, each with its reference. */
function copiedWhole(from: Y.Doc, copy: Y.Doc): boolean {
  const refs = (doc: Y.Doc) => [...attachmentRefs(doc)].sort().join(" ");
  return (
    wordsOf(from) === wordsOf(copy) &&
    imageCount(from) === imageCount(copy) &&
    refs(from) === refs(copy)
  );
}

/** Where a tab's document has got to: changed since, it holds what a copy taken then does not. */
const stateOf = (tabId: string) =>
  withDetachedDoc(tabId, (doc) => Y.encodeStateVector(doc)).catch(() => null);

const same = (a: Uint8Array | null, b: Uint8Array | null) =>
  a !== null && b !== null && a.length === b.length && a.every((byte, at) => byte === b[at]);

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

  // Each copied apart, and checked, before anything is written; with where
  // it had got to, to see whether it changes before it is closed.
  const copies: { id: string; copy: Y.Doc; state: Uint8Array }[] = [];
  for (const id of chosen) {
    const read = await withDetachedDoc(id, (doc) => {
      const copy = copyOf(doc);
      return copiedWhole(doc, copy) ? { copy, state: Y.encodeStateVector(doc) } : null;
    }).catch(() => null);
    if (!read) return { kind: "refused", tabId: id, why: "unreadable" };
    copies.push({ id, ...read });
  }
  if (!(await holdsOwn(into)) && copies.every(({ copy }) => wordsOf(copy) === "")) {
    return { kind: "intoRefused", why: "empty" };
  }

  const order = (await loadTabs(userKey)).ids;
  // Closed elsewhere meanwhile, or never made: what is written into it would
  // go with it (sync/docs drops edits to a note not here).
  if (!(await there(into))) return { kind: "intoRefused", why: "gone" };
  const doc = await acquireDoc(into);
  let added: string[] = [];
  let stored = false;
  try {
    added = appendQuickBodies(
      copies.map(({ copy }) => copy),
      doc,
    );
    await flushDoc(into);
    // Still there as it was stored: or closed elsewhere meanwhile, taking
    // what was added with it.
    stored = await there(into);
  } finally {
    // Not stored: taken out again, the tabs left as they were.
    if (!stored && added.length > 0) {
      removeBlocks(doc, added);
      await flushDoc(into).catch(() => undefined);
    }
    await releaseDoc(into);
  }
  if (!stored) return { kind: "intoRefused", why: "gone" };

  const tabs: Merged["tabs"] = [];
  const left: string[] = [];
  for (const { id, state } of copies) {
    // Changed since it was copied: left open, all of it still its own.
    if (!same(state, await stateOf(id))) {
      left.push(id);
      continue;
    }
    try {
      await closeTab(userKey, id);
      tabs.push({ id, at: order.indexOf(id) });
    } catch {
      left.push(id);
    }
  }
  // Closing may have shown another: the one written into stays shown.
  await showTab(userKey, into).catch(() => undefined);
  return { kind: "merged", merged: { into, tabs, added }, kept: left };
}

/**
 * 元に戻す: the tabs closed put back, each where it was (one not this
 * device's, only out of the trash), and only then the blocks added taken
 * out of the tab shown, those still there: stopped between the two, what
 * was put together is in both, never in neither.
 */
export async function undoMerge(userKey: string, merged: Merged): Promise<void> {
  for (const { id, at } of [...merged.tabs].sort((a, b) => a.at - b.at)) {
    await restoreTab(userKey, id, at);
  }
  const doc = await acquireDoc(merged.into);
  try {
    removeBlocks(doc, merged.added);
    await flushDoc(merged.into);
  } finally {
    await releaseDoc(merged.into);
  }
  await showTab(userKey, merged.into).catch(() => undefined);
}
