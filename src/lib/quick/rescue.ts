"use client";

import * as Y from "yjs";
import { db } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { appendQuickBody, quickKey } from "@/lib/quick/body";
import { newTabId } from "@/lib/quick/draft";
import { type RescueStash, rescueKey } from "@/lib/quick/rescue-stash";
import { makeTabNote, readSaved } from "@/lib/quick/tabs";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * What this device wrote in a quick note tab and had not sent, as the tab
 * was put into another elsewhere and deleted for good (kept as the deletion
 * was taken in, lib/quick/rescue-stash): made a tab of its own, so that it
 * is not lost. All the tab held here goes into it, as the tab's words are
 * put into another (lib/quick/body appendQuickBody): some of it may be in
 * the tab it was put into as well. Nothing is made where what was not sent
 * changes nothing the tab shows (what it says, its files), nor for a tab
 * saved to a note that is locked now: what it holds is that note's, which
 * a tab is not to show unencrypted (lib/quick/locked-tabs).
 */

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

/**
 * Each kept tab made a tab of its own, or let go of (see above). Each is
 * taken out of storage first, in one go, so that one window alone makes
 * it; one that could not be made is put back, for the next time (the
 * repair pass asks too). The tabs made.
 */
export async function settleRescues(): Promise<string[]> {
  const database = db();
  const claimed = await database.transaction("rw", database.meta, async () => {
    const rows = await database.meta.where("key").startsWith(`${META.quickRescue}:`).toArray();
    await database.meta.bulkDelete(rows.map((row) => row.key));
    return rows.map((row) => row.value as RescueStash);
  });
  const made: string[] = [];
  for (const stash of claimed) {
    try {
      const tabId = await rescue(stash);
      if (tabId) made.push(tabId);
    } catch {
      await database.meta
        .put({ key: rescueKey(stash.noteId), value: stash })
        .catch(() => undefined);
    }
  }
  return made;
}
