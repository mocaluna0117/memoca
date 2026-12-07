"use client";

import * as Y from "yjs";
import { db } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { discardStaged, refFor, stageUpload } from "@/lib/media/attachments";
import { copiedBlob } from "@/lib/media/blob-copy";
import { appendQuickBody, quickKey, replaceImageUrls } from "@/lib/quick/body";
import { newTabId } from "@/lib/quick/draft";
import { type RescueStash, rescueKey } from "@/lib/quick/rescue-stash";
import { makeTabNote, readSaved, writeSaved } from "@/lib/quick/tabs";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * What this device wrote in a quick note tab and had not sent, as the tab
 * was put into another elsewhere and deleted for good (kept as the deletion
 * was taken in, lib/quick/rescue-stash): made a tab of its own, so that it
 * is not lost. All the tab held here goes into it, as the tab's words are
 * put into another (lib/quick/body appendQuickBody): some of it may be in
 * the tab it was put into as well. So does the note it was saved to, if it
 * was (lib/quick/tabs): such a tab follows that note, deleted by the repair
 * pass as the note is locked (lib/quick/locked-tabs). Its files not sent
 * yet go up as the new tab's own. Nothing is made where what was not sent
 * changes nothing the tab shows (what it says, its files), nor for a tab
 * saved to a note that is locked now: what it holds is that note's, which
 * a tab is not to show unencrypted.
 */

/** How long a window that took a kept tab up has to make it one, before another may. */
const CLAIM_MS = 5 * 60 * 1000;

/** A tab's document as stored: all of it, or only what the server had. */
function build(stash: RescueStash, sentOnly: boolean): Y.Doc {
  const doc = new Y.Doc();
  if (stash.snapshot) Y.applyUpdate(doc, stash.snapshot);
  for (const update of stash.updates) {
    if (!sentOnly || update.pushed === 1) Y.applyUpdate(doc, update.data);
  }
  return doc;
}

const refsOf = (doc: Y.Doc) => [...attachmentRefs(doc)].sort().join(" ");

/**
 * The deleted tab's files not sent yet, staged again as the new tab's, and
 * its body pointed at them. Each copied in memory first (a file read from
 * the device and written again can be lost in WebKit: lib/media/blob-copy).
 */
async function moveFiles(from: string, tabId: string, doc: Y.Doc): Promise<void> {
  const waiting = await db().pendingUploads.where("noteId").equals(from).toArray();
  const urls = new Map<string, string>();
  for (const item of waiting) {
    const blob = await copiedBlob(item.blob);
    const ref = await stageUpload({
      noteId: tabId,
      file: new File([blob], item.name, { type: item.mime }),
      prepared: { blob, mime: item.mime, width: item.width ?? 0, height: item.height ?? 0 },
    });
    urls.set(refFor(item.attachmentId), ref);
  }
  replaceImageUrls(doc, urls);
}

/** Made a tab of its own, if it is to be (see above): its id. */
async function rescue(stash: RescueStash): Promise<string | null> {
  const all = build(stash, false);
  const sent = build(stash, true);
  try {
    if (quickKey(all) === quickKey(sent) && refsOf(all) === refsOf(sent)) return null;
    if (extractText(all, Number.POSITIVE_INFINITY).trim() === "" && refsOf(all) === "") return null;
    const saved = readSaved(all);
    if (saved) {
      const note = await db().notes.get(saved.noteId);
      if (note?.locked && !note.purged) return null;
    }
    const tabId = newTabId();
    await makeTabNote(tabId);
    const doc = await acquireDoc(tabId);
    try {
      appendQuickBody(all, doc);
      if (saved) writeSaved(doc, saved);
      await moveFiles(stash.noteId, tabId, doc);
      await flushDoc(tabId);
    } finally {
      await releaseDoc(tabId);
    }
    return tabId;
  } finally {
    all.destroy();
    sent.destroy();
  }
}

/** The deleted tab's files not sent, let go of: moved to the new tab, or nothing to keep them for. */
async function dropFiles(from: string): Promise<void> {
  const waiting = await db().pendingUploads.where("noteId").equals(from).toArray();
  for (const item of waiting) await discardStaged(item.attachmentId);
}

/**
 * Each kept tab made a tab of its own, or let go of (see above). Each is
 * taken up first, in one go, so that one window alone makes it, and let go
 * of once it is done; one that could not be made is left for the next time
 * (the repair pass asks too). The tabs made.
 */
export async function settleRescues(): Promise<string[]> {
  const database = db();
  const now = Date.now();
  const claimed = await database.transaction("rw", database.meta, async () => {
    const rows = await database.meta.where("key").startsWith(`${META.quickRescue}:`).toArray();
    const free = rows
      .map((row) => row.value as RescueStash)
      .filter((stash) => !stash.claimedAt || now - stash.claimedAt > CLAIM_MS);
    await database.meta.bulkPut(
      free.map((stash) => ({ key: rescueKey(stash.noteId), value: { ...stash, claimedAt: now } })),
    );
    return free;
  });
  const made: string[] = [];
  for (const stash of claimed) {
    try {
      const tabId = await rescue(stash);
      if (tabId) made.push(tabId);
      await dropFiles(stash.noteId).catch(() => undefined);
      await database.meta.delete(rescueKey(stash.noteId));
    } catch {
      await database.meta
        .put({ key: rescueKey(stash.noteId), value: { ...stash, claimedAt: undefined } })
        .catch(() => undefined);
    }
  }
  return made;
}
