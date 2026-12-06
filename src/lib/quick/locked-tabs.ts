"use client";

import type { ConvexReactClient } from "convex/react";
import type * as Y from "yjs";
import { api } from "@convex/_generated/api";
import { vault } from "@/lib/crypto/vault";
import { db, getMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { appendQuickBody, imageUrls, quickKey } from "@/lib/quick/body";
import { type SavedAs, closeTab, unsaved } from "@/lib/quick/draft";
import { readSaved, writeSaved } from "@/lib/quick/tabs";
import { isQuickTab } from "@/lib/quick/todo-id";
import { forgetWrittenHere, leftSoHere } from "@/lib/quick/written-here";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { setNoteTrashed } from "@/lib/sync/mutations";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * How long a tab is left alone after it was last written in: the quick
 * window may still hold what was typed last, not yet stored where this pass
 * reads it, and the pass runs as sync settles, while someone types.
 */
const QUIET_MS = 5 * 60_000;

/** What a tab holds, as its document says. */
type Held = { saved: SavedAs | null; text: string; key: string; images: string[] };

/**
 * No quick note's tab keeps, unencrypted, what a locked note holds.
 *
 * A tab is a note of its own, synced as any note is (lib/quick/tabs), and a
 * tab saved stays as it is. Its note locked later, the tab still held the
 * same words, and its pictures, unlocked, on the server. So a tab whose note
 * is locked goes, for good: what was written in it since it was saved is
 * first added at the end of the locked note (the vault open), so nothing is
 * lost; and it goes only once that note no longer shows the tab's own
 * pictures (the repair pass gives it encrypted copies of them first).
 *
 * A tab closed is only deleted: what was in it went as the person closed it.
 *
 * Added only by the device it was last written in, as it was left there,
 * into the note it was saved to then (written-here): a tab is an ordinary
 * note, which the server can write, and what is added goes into the locked
 * note sealed, as the person's own. A tab not so is left: the quick note
 * shows it, and asks whether it goes into the note (tabQuestion).
 *
 * Run by the repair pass (lib/vault/reconcile), so tabs from before, from
 * other devices and from locks done a folder at a time are seen to as well.
 * The number of tabs deleted.
 */
export async function retireLockedTabs(client: ConvexReactClient): Promise<number> {
  // Deleting for good waits for the network (see trash-view): not with none.
  if (typeof navigator !== "undefined" && !navigator.onLine) return 0;
  const database = db();
  const tabs = await database.notes
    .filter((note) => isQuickTab(note.noteId) && !note.purged)
    .toArray();
  let retired = 0;
  for (const tab of tabs) {
    const body = await database.bodies.get(tab.noteId);
    if (Date.now() - Math.max(tab.updatedAt, body?.updatedAt ?? 0) < QUIET_MS) continue;
    const held = await withDetachedDoc<Held>(tab.noteId, heldIn).catch(() => null);
    if (!held?.saved) continue;
    const note = await database.notes.get(held.saved.noteId);
    if (!note || !note.locked || note.purged) continue;

    const images = held.images.map((key) => ({ key }));
    // A tab closed (in the trash) is gone as the person closed it: what was
    // in it was thrown away, saved, put into the Todo or into another tab,
    // not to come back at the end of the note. Only deleted for good.
    const open = tab.deletedAt === null;
    if (open && unsaved({ text: held.text, key: held.key, images, saved: held.saved })) {
      // Written only encrypted: with the vault closed, left for when it opens.
      if (!vault.isUnlocked) continue;
      if (!(await leftSoHere(tab.noteId, held.key, note.noteId))) continue;
      await addToNote(tab.noteId, note.noteId, held);
    }

    if ((await retire(client, tab.noteId, note.noteId)) === "deleted") retired += 1;
  }
  return retired;
}

/**
 * Deletes a tab whose note is locked, once that note no longer shows the
 * tab's own pictures: "kept" while it does (the repair pass gives the note
 * copies of its own first), or while the vault, closed, cannot say, or the
 * server has not taken the deletion yet.
 */
async function retire(
  client: ConvexReactClient,
  tabId: string,
  noteId: string,
): Promise<"deleted" | "kept"> {
  // Its own pictures, while the locked note still shows them, stay: the
  // note is given copies of its own first. Only the vault can say what a
  // locked note shows.
  const own = new Set(
    (await db().attachments.where("noteId").equals(tabId).toArray())
      .filter((file) => file.deletedAt === null)
      .map((file) => file.attachmentId),
  );
  if (own.size > 0) {
    if (!vault.isUnlocked) return "kept";
    const shown = await withDetachedDoc(noteId, (doc) => attachmentRefs(doc)).catch(() => null);
    if (!shown || shown.some((id) => own.has(id))) return "kept";
  }
  if (!(await deleteTab(client, tabId))) return "kept";
  await forgetWrittenHere(tabId);
  return "deleted";
}

/** What reads what a tab holds. */
const heldIn = (doc: Y.Doc): Held => ({
  saved: readSaved(doc),
  text: extractText(doc),
  key: quickKey(doc),
  images: imageUrls(doc),
});

/**
 * A tab the person is asked about, in the quick note: saved to a note that
 * is locked now, something written in it since, and not as this device left
 * it (what this device wrote, the repair pass adds by itself). Such a tab
 * is kept unencrypted on the server, and what was added to it may be
 * anyone's, the server's included: so it is shown, and the person says
 * whether it goes at the end of the locked note or is thrown away. `key` is
 * what it held when it was shown: only that is moved.
 */
export type TabQuestion = { tabId: string; noteId: string; key: string };

/** Whether to ask about a tab, as its document stands now. */
export async function tabQuestion(tabId: string, doc: Y.Doc): Promise<TabQuestion | null> {
  const held = heldIn(doc);
  if (!held.saved) return null;
  const note = await db().notes.get(held.saved.noteId);
  if (!note || !note.locked || note.purged) return null;
  const images = held.images.map((key) => ({ key }));
  if (!unsaved({ text: held.text, key: held.key, images, saved: held.saved })) return null;
  if (await leftSoHere(tabId, held.key, note.noteId)) return null;
  return { tabId, noteId: note.noteId, key: held.key };
}

/** What became of an answer: done; the tab changed since it was shown (ask again); the vault closed; or not yet. */
export type TabAnswer = "done" | "changed" | "vaultClosed" | "later";

/** The tab as it is now, if it is still as it was when asked about. */
async function asAsked(question: TabQuestion): Promise<Held | null> {
  const held = await withDetachedDoc<Held>(question.tabId, heldIn).catch(() => null);
  if (!held?.saved || held.key !== question.key || held.saved.noteId !== question.noteId)
    return null;
  const note = await db().notes.get(question.noteId);
  return note?.locked && !note.purged ? held : null;
}

/** The person says what a tab holds goes at the end of its locked note: added (sealed), and the tab deleted. */
export async function moveLockedTab(
  client: ConvexReactClient,
  question: TabQuestion,
): Promise<TabAnswer> {
  if (!vault.isUnlocked) return "vaultClosed";
  const held = await asAsked(question);
  if (!held) return "changed";
  await addToNote(question.tabId, question.noteId, held);
  // Left, if it cannot go yet, saved as it is now: not asked about again,
  // and deleted by the repair pass.
  await retire(client, question.tabId, question.noteId);
  return "done";
}

/** The person says a tab of a locked note is to be thrown away: deleted for good, with nothing added. */
export async function discardLockedTab(
  client: ConvexReactClient,
  question: TabQuestion,
): Promise<TabAnswer> {
  if (!(await asAsked(question))) return "changed";
  const own = await db().attachments.where("noteId").equals(question.tabId).count();
  if (own > 0 && !vault.isUnlocked) return "vaultClosed";
  return (await retire(client, question.tabId, question.noteId)) === "deleted" ? "done" : "later";
}

/** Adds what a tab holds at the end of its locked note, and marks the tab saved as it is now. */
async function addToNote(tabId: string, noteId: string, held: Held): Promise<void> {
  const note = await acquireDoc(noteId);
  try {
    const tab = await acquireDoc(tabId);
    try {
      appendQuickBody(tab, note);
      await flushDoc(noteId);
      // Saved as it is now, on every device: none adds it again.
      writeSaved(tab, {
        ...held.saved!,
        noteId,
        text: held.text,
        key: held.key,
        images: held.images,
      });
      await flushDoc(tabId);
    } finally {
      await releaseDoc(tabId);
    }
  } finally {
    await releaseDoc(noteId);
  }
}

/** Closes a tab, here and on every device, and deletes its note for good. Whether the server took it. */
async function deleteTab(client: ConvexReactClient, tabId: string): Promise<boolean> {
  const userKey = await getMeta<string | null>(META.userKey, null);
  if (userKey) await closeTab(userKey, tabId);
  const before = await db().notes.get(tabId);
  if (before && before.deletedAt === null) await setNoteTrashed(tabId, true);
  const trashed = await db().notes.get(tabId);
  if (!trashed || trashed.deletedAt === null) return false;
  try {
    await client.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: [tabId],
      trashedAt: { [tabId]: trashed.ts.trash },
    });
    return true;
  } catch {
    // Left in the trash: the next pass asks again.
    return false;
  }
}
