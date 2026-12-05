"use client";

import type { ConvexReactClient } from "convex/react";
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
 * Added only by the device it was last written in, as it was left there,
 * into the note it was saved to then (written-here): a tab is an ordinary
 * note, which the server can write, and what is added goes into the locked
 * note sealed, as the person's own. A tab not so is left for that device.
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
    const held = await withDetachedDoc<Held>(tab.noteId, (doc) => ({
      saved: readSaved(doc),
      text: extractText(doc),
      key: quickKey(doc),
      images: imageUrls(doc),
    })).catch(() => null);
    if (!held?.saved) continue;
    const note = await database.notes.get(held.saved.noteId);
    if (!note || !note.locked || note.purged) continue;

    const images = held.images.map((key) => ({ key }));
    if (unsaved({ text: held.text, key: held.key, images, saved: held.saved })) {
      // Written only encrypted: with the vault closed, left for when it opens.
      if (!vault.isUnlocked) continue;
      if (!(await leftSoHere(tab.noteId, held.key, note.noteId))) continue;
      await addToNote(tab.noteId, note.noteId, held);
    }

    // Its own pictures, while the locked note still shows them, stay: the
    // note is given copies of its own first. Only the vault can say what a
    // locked note shows.
    const own = new Set(
      (await database.attachments.where("noteId").equals(tab.noteId).toArray())
        .filter((file) => file.deletedAt === null)
        .map((file) => file.attachmentId),
    );
    if (own.size > 0) {
      if (!vault.isUnlocked) continue;
      const shown = await withDetachedDoc(note.noteId, (doc) => attachmentRefs(doc)).catch(
        () => null,
      );
      if (!shown || shown.some((id) => own.has(id))) continue;
    }

    if (await deleteTab(client, tab.noteId)) {
      await forgetWrittenHere(tab.noteId);
      retired += 1;
    }
  }
  return retired;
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
