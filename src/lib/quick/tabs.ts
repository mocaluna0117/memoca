"use client";

import * as Y from "yjs";
import type { SavedAs } from "@/lib/quick/draft";
import { db } from "@/lib/db";
import { createNote, renameNote } from "@/lib/sync/mutations";
import type { StatusStore } from "@/lib/sync/status-store";

/**
 * A quick note's tab, as the account's: a note of its own (its id the
 * tab's, lib/quick/draft newTabId), synced as any note is, so that every
 * device has the same tabs and what is written in them, and kept out of
 * Memoca's own lists (lib/quick/todo-id isHiddenNote). What it was last
 * saved as is kept in it too (SAVED), the same on every device.
 */

/** The map, in a tab's document, of what it was last saved as. */
const SAVED = "quickSaved";

/** Makes a tab's note: at the top level, with no title, a quick note's. */
export async function makeTabNote(noteId: string): Promise<void> {
  await createNote({ folderId: null, topLevel: true, title: "", kind: "quick", noteId });
}

/**
 * Writes a tab's title, as typed, into its note: what its tab is called,
 * on every device, and what the note it is saved as will be. Never
 * numbered: tabs are no folder's (lib/note-titles), and two may share one.
 */
export function writeTabTitle(noteId: string, title: string): Promise<void> {
  return renameNote(noteId, title, { settle: false });
}

/** How long a tab with no note waits, on a device not caught up yet, for the account's tabs to come in. */
const WAIT_FOR_TABS_MS = 4_000;

/**
 * Waits, for a tab with no note, until this device has caught up with the
 * server (online, for a moment at most), before its note is made: a device
 * new to the account shows a tab of its own at first, which is let go of as
 * the account's tabs come in (lib/quick/draft), and is made no note. Whether
 * the tab is still shown (`gone` not) and has no note yet.
 */
export async function waitForTabs(
  noteId: string,
  status: StatusStore,
  gone: () => boolean,
): Promise<boolean> {
  const synced = () => {
    const now = status.get();
    return now.lastSyncAt !== null && !now.catchingUp;
  };
  const until = Date.now() + WAIT_FOR_TABS_MS;
  while (
    !(await db().notes.get(noteId)) &&
    navigator.onLine !== false &&
    !synced() &&
    Date.now() < until &&
    !gone()
  ) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return !gone() && !(await db().notes.get(noteId));
}

/** What a tab was last saved as, if it has been: saved again, that note is written over. */
export function readSaved(doc: Y.Doc): SavedAs | null {
  const saved = doc.getMap(SAVED).get("saved") as SavedAs | undefined;
  return saved && typeof saved.noteId === "string" ? saved : null;
}

/** Keeps what a tab was saved as, in its document: every device has it. */
export function writeSaved(doc: Y.Doc, saved: SavedAs): void {
  doc.getMap(SAVED).set("saved", saved);
}

/** Calls `told` whenever what a tab was saved as changes (here, or on another device). */
export function onSavedChange(doc: Y.Doc, told: () => void): () => void {
  const map = doc.getMap(SAVED);
  map.observe(told);
  return () => map.unobserve(told);
}
