"use client";

import { uuidv7 } from "uuidv7";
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
 *
 * Done a step at a time, each step kept in the stash as it is done (the
 * new tab's id, each file staged again), so that one stopped part way is
 * taken up again where it stopped: one tab made, each file staged once,
 * the body written once, with its files' new references in it.
 */

/** How long a window that took a kept tab up has, at each step, before another may take it up. */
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
const holds = (doc: Y.Doc) =>
  extractText(doc, Number.POSITIVE_INFINITY).trim() !== "" || attachmentRefs(doc).length > 0;

/**
 * Changes a kept tab, while this window holds it (`token`), its hold
 * renewed: null takes it out. Whether this window still held it.
 */
async function change(
  noteId: string,
  token: string,
  next: (stash: RescueStash) => RescueStash | null,
): Promise<boolean> {
  const database = db();
  return database.transaction("rw", database.meta, async () => {
    const row = await database.meta.get(rescueKey(noteId));
    const stash = row?.value as RescueStash | undefined;
    if (!stash || stash.claim?.token !== token) return false;
    const changed = next(stash);
    if (changed) {
      await database.meta.put({
        key: rescueKey(noteId),
        value: { ...changed, claim: changed.claim && { token, at: Date.now() } },
      });
    } else {
      await database.meta.delete(rescueKey(noteId));
    }
    return true;
  });
}

/** Whether a kept tab is to be made one (see above). */
async function toRescue(stash: RescueStash): Promise<boolean> {
  const all = build(stash, false);
  const sent = build(stash, true);
  try {
    if (quickKey(all) === quickKey(sent) && refsOf(all) === refsOf(sent)) return false;
    if (!holds(all)) return false;
    const saved = readSaved(all);
    if (!saved) return true;
    const note = await db().notes.get(saved.noteId);
    return !(note?.locked && !note.purged);
  } finally {
    all.destroy();
    sent.destroy();
  }
}

/** The deleted tab's files not sent, let go of: staged again as the new tab's, or nothing to keep them for. */
async function dropFiles(from: string): Promise<void> {
  const waiting = await db().pendingUploads.where("noteId").equals(from).toArray();
  for (const item of waiting) await discardStaged(item.attachmentId);
}

/**
 * Makes a kept tab a tab of its own, from wherever it was stopped before
 * (see above): its id, or null if it is not to be made, or this window no
 * longer holds it.
 */
async function rescue(first: RescueStash, token: string): Promise<string | null> {
  let stash = first;
  const keep = async (next: RescueStash) => {
    if (!(await change(stash.noteId, token, () => next))) throw new Error("let go of");
    stash = next;
  };

  // Decided once, before anything is made: taken up again, it is made on
  // (one saved to a note locked since is then that note's tab, which the
  // repair pass sees to, lib/quick/locked-tabs).
  if (!stash.tabId && !(await toRescue(stash))) {
    if (await change(stash.noteId, token, () => null)) await dropFiles(stash.noteId);
    return null;
  }

  // Its id first, kept: taken up again, the same tab.
  const tabId = stash.tabId ?? newTabId();
  if (!stash.tabId) await keep({ ...stash, tabId });
  if (!(await db().notes.get(tabId))) await makeTabNote(tabId);

  // Its files not sent, each staged again as the new tab's, and kept so.
  // Each copied in memory first (a file read from the device and written
  // again can be lost in WebKit: lib/media/blob-copy).
  const waiting = await db().pendingUploads.where("noteId").equals(stash.noteId).toArray();
  for (const item of waiting) {
    const from = refFor(item.attachmentId);
    if (stash.files?.[from]) continue;
    const blob = await copiedBlob(item.blob);
    const ref = await stageUpload({
      noteId: tabId,
      file: new File([blob], item.name, { type: item.mime }),
      prepared: { blob, mime: item.mime, width: item.width ?? 0, height: item.height ?? 0 },
    });
    await keep({ ...stash, files: { ...stash.files, [from]: ref } });
  }

  // Its body, with its files' new references, written once: so marked,
  // not told by what the tab holds (written in meanwhile, it would not be).
  // Stopped between the two, it is written twice, never not at all.
  if (!stash.written) {
    // Still this window's to write.
    await keep(stash);
    const all = build(stash, false);
    try {
      replaceImageUrls(all, new Map(Object.entries(stash.files ?? {})));
      const saved = readSaved(all);
      const doc = await acquireDoc(tabId);
      try {
        doc.transact(() => {
          appendQuickBody(all, doc);
          if (saved) writeSaved(doc, saved);
        });
        await flushDoc(tabId);
      } finally {
        await releaseDoc(tabId);
      }
    } finally {
      all.destroy();
    }
    await keep({ ...stash, written: true });
  }

  // Its old files let go of only while this window still held it.
  if (await change(stash.noteId, token, () => null)) await dropFiles(stash.noteId);
  return tabId;
}

/**
 * Each kept tab made a tab of its own, or let go of (see above). Those no
 * window holds are taken up first, in one go, so that one window alone
 * works on each; one stopped part way is let go of, to be taken up again
 * (here, by the repair pass, or by another window). The tabs made.
 */
export async function settleRescues(): Promise<string[]> {
  const database = db();
  const token = uuidv7();
  const now = Date.now();
  const claimed = await database.transaction("rw", database.meta, async () => {
    const rows = await database.meta.where("key").startsWith(`${META.quickRescue}:`).toArray();
    const free = rows
      .map((row) => row.value as RescueStash)
      .filter((stash) => !stash.claim || now - stash.claim.at > CLAIM_MS)
      .map((stash) => ({ ...stash, claim: { token, at: now } }));
    await database.meta.bulkPut(
      free.map((stash) => ({ key: rescueKey(stash.noteId), value: stash })),
    );
    return free;
  });
  const made: string[] = [];
  for (const stash of claimed) {
    try {
      // Renewed as it is begun: others wait on each, not on all before it.
      if (!(await change(stash.noteId, token, (kept) => kept))) continue;
      const fresh = (await database.meta.get(rescueKey(stash.noteId)))?.value as RescueStash;
      const tabId = await rescue(fresh, token);
      if (tabId) made.push(tabId);
    } catch {
      await change(stash.noteId, token, (kept) => ({ ...kept, claim: undefined })).catch(
        () => false,
      );
    }
  }
  return made;
}
