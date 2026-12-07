"use client";

import { uuidv7 } from "uuidv7";
import * as Y from "yjs";
import { db } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { discardStaged, refFor, stageUpload } from "@/lib/media/attachments";
import { copiedBlob } from "@/lib/media/blob-copy";
import { idFromRef } from "@/lib/media/ref";
import { appendQuickBody, quickKey, replaceImageUrls } from "@/lib/quick/body";
import { newTabId } from "@/lib/quick/draft";
import { contentOf, markClosed, sameContent } from "@/lib/quick/closed";
import { type RescueStash, heldNow, rescueKey } from "@/lib/quick/rescue-stash";
import { makeTabNote, readSaved, writeSaved } from "@/lib/quick/tabs";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { setNoteTrashed } from "@/lib/sync/mutations";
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
 * Begun once nothing has been written in it for a moment (see
 * {@link QUIET_MS}), and no window is making an image ready for it: what
 * an editor in another window stores after the deletion, or an image put
 * in then, is added to what was kept (lib/quick/rescue-stash), until it is
 * closed to that, as its files are read to be staged again.
 *
 * Done a step at a time, each step kept in the stash as it is done (the
 * new tab's id, each file's new id, then each file staged again under it),
 * so that one stopped part way is taken up again where it stopped: one
 * tab made, each file staged once, the body written once, with its files'
 * new references in it.
 */

/** How long a window that took a kept tab up has, at each step, before another may take it up. */
const CLAIM_MS = 5 * 60 * 1000;

/** How long nothing is to have been written in a kept tab before it is made a tab. */
export const QUIET_MS = 5_000;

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
 * Changes a kept tab as it is stored, while this window holds it
 * (`token`), its hold renewed: null takes it out. What was written in it
 * meanwhile stays (rescue-stash appendLate). Whether this window still
 * held it.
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

/**
 * Closes a kept tab this window holds (`token`) to what is written in it
 * from now on, as it is stored then: all that was is in what this
 * returns. Not while a window makes an image ready for it ("held"), let
 * go of then, to be taken up once it is put in; null if this window no
 * longer holds it.
 */
async function close(noteId: string, token: string): Promise<RescueStash | "held" | null> {
  const database = db();
  return database.transaction("rw", database.meta, async () => {
    const stored = (await database.meta.get(rescueKey(noteId)))?.value as RescueStash | undefined;
    if (!stored || stored.claim?.token !== token) return null;
    if (await heldNow(noteId)) {
      await database.meta.put({ key: rescueKey(noteId), value: { ...stored, claim: undefined } });
      return "held";
    }
    const closed: RescueStash = { ...stored, closed: true, claim: { token, at: Date.now() } };
    await database.meta.put({ key: rescueKey(noteId), value: closed });
    return closed;
  });
}

/** Whether a kept tab is to be made one (see above). */
async function toRescue(stash: RescueStash): Promise<boolean> {
  const all = build(stash, false);
  const sent = build(stash, true);
  try {
    // One put into another here: against what was copied, sent or not.
    if (stash.copied) {
      if (sameContent(stash.copied, contentOf(all))) return false;
    } else if (quickKey(all) === quickKey(sent) && refsOf(all) === refsOf(sent)) return false;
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
  // Each step kept on what is stored, not on this copy of it: what was
  // written in it meanwhile is not taken out again.
  const keep = async (patch: (stored: RescueStash) => Partial<RescueStash>) => {
    let kept: RescueStash | undefined;
    const held = await change(stash.noteId, token, (stored) => {
      kept = { ...stored, ...patch(stored) };
      return kept;
    });
    if (!held || !kept) throw new Error("let go of");
    stash = kept;
  };

  // Decided once, before anything is made: taken up again, it is made on
  // (one saved to a note locked since is then that note's tab, which the
  // repair pass sees to, lib/quick/locked-tabs).
  if (!stash.tabId && !(await toRescue(stash))) {
    // Let go of as it was judged: written in since, judged again later.
    let dropped = false;
    await change(stash.noteId, token, (stored) => {
      if (stored.updates.length !== stash.updates.length) return { ...stored, claim: undefined };
      dropped = true;
      return null;
    });
    if (dropped) await dropFiles(stash.noteId);
    return null;
  }

  // Its id first, kept: taken up again, the same tab.
  const tabId = stash.tabId ?? newTabId();
  if (!stash.tabId) await keep(() => ({ tabId }));
  if (!(await db().notes.get(tabId))) await makeTabNote(tabId);

  // Closed before its files are read: an image put in it is staged first
  // and then written in, so each one written in it is among them.
  if (!stash.closed) {
    const closed = await close(stash.noteId, token);
    if (closed === null) throw new Error("let go of");
    if (closed === "held") return null;
    stash = closed;
  }

  // Its files not sent, each staged again as the new tab's under an id
  // kept first: taken up again, staged under the same one, if it was not
  // yet. Each copied in memory first (a file read from the device and
  // written again can be lost in WebKit: lib/media/blob-copy).
  const waiting = await db().pendingUploads.where("noteId").equals(stash.noteId).toArray();
  for (const item of waiting) {
    const from = refFor(item.attachmentId);
    if (!stash.files?.[from]) {
      const to = refFor(uuidv7());
      await keep((stored) => ({ files: { ...stored.files, [from]: stored.files?.[from] ?? to } }));
    }
    const attachmentId = idFromRef(stash.files![from]!)!;
    // Staged under it already (and maybe sent): as it is.
    if (await db().attachments.get(attachmentId)) continue;
    const blob = await copiedBlob(item.blob);
    await stageUpload({
      noteId: tabId,
      file: new File([blob], item.name, { type: item.mime }),
      prepared: { blob, mime: item.mime, width: item.width ?? 0, height: item.height ?? 0 },
      attachmentId,
    });
  }

  // Its body, with its files' new references, written once: so marked,
  // not told by what the tab holds (written in meanwhile, it would not be).
  // Stopped between the two, it is written twice, never not at all.
  if (!stash.written) {
    // Still this window's to write.
    await keep(() => ({}));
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
    await keep(() => ({ written: true }));
  }

  // One closed here goes to the trash, as it was left: marked so, as a tab
  // closed there is. Taken up again, not a second time.
  if (stash.closedHere) {
    const made = await db().notes.get(tabId);
    if (made && !made.purged && made.deletedAt === null) {
      await keep(() => ({}));
      await setNoteTrashed(tabId, true);
      await markClosed(tabId);
    }
  }

  // Its old files let go of only while this window still held it.
  if (await change(stash.noteId, token, () => null)) await dropFiles(stash.noteId);
  return tabId;
}

/**
 * Whether a kept tab is ready to be taken up: being written already, or
 * nothing written in it for {@link QUIET_MS} and no image being made ready
 * for it.
 */
async function ready(stash: RescueStash, now: number): Promise<boolean> {
  if (stash.closed) return true;
  return now - stash.at >= QUIET_MS && !(await heldNow(stash.noteId, now));
}

/** Whether no window holds a kept tab, or the one that did has not been heard of for too long. */
const free = (stash: RescueStash, now: number) => !stash.claim || now - stash.claim.at > CLAIM_MS;

/**
 * How long until a kept tab no window holds is to be seen to again, after
 * settleRescues was asked at `settledAt`: when it is ready, for one still
 * waiting to be (written in a moment ago, or held, looked at again a while
 * later), null for none. One that was ready then and is still kept could
 * not be made: left to the repair pass and the sync engine's next round.
 */
export async function rescuesDueIn(settledAt: number, now = Date.now()): Promise<number | null> {
  const rows = await db().meta.where("key").startsWith(`${META.quickRescue}:`).toArray();
  let soonest: number | null = null;
  for (const stash of rows.map((row) => row.value as RescueStash)) {
    if (!free(stash, now) || stash.closed) continue;
    const readyAt = stash.at + QUIET_MS;
    let wait: number;
    if (await heldNow(stash.noteId, now)) wait = QUIET_MS;
    else if (readyAt > settledAt) wait = Math.max(readyAt - now, 0);
    else continue;
    soonest = soonest === null ? wait : Math.min(soonest, wait);
  }
  return soonest;
}

/**
 * Each kept tab made a tab of its own, or let go of (see above). Those no
 * window holds and that are ready (see {@link ready}) are taken up first,
 * in one go, so that one window alone works on each; one stopped part way
 * is let go of, to be taken up again (here, by the repair pass, or by
 * another window). The tabs made.
 */
export async function settleRescues(now = Date.now()): Promise<string[]> {
  const database = db();
  const token = uuidv7();
  const rows = await database.meta.where("key").startsWith(`${META.quickRescue}:`).toArray();
  const due = new Set<string>();
  for (const stash of rows.map((row) => row.value as RescueStash)) {
    if (free(stash, now) && (await ready(stash, now))) due.add(stash.noteId);
  }
  if (due.size === 0) return [];
  const claimed = await database.transaction("rw", database.meta, async () => {
    const taken: RescueStash[] = [];
    for (const noteId of due) {
      const stash = (await database.meta.get(rescueKey(noteId)))?.value as RescueStash | undefined;
      // Taken up by another window, written in, or held, since it was read.
      if (!stash || !free(stash, now)) continue;
      if (!stash.closed && (now - stash.at < QUIET_MS || (await heldNow(noteId, now)))) continue;
      const claim = { token, at: Date.now() };
      await database.meta.put({ key: rescueKey(noteId), value: { ...stash, claim } });
      taken.push({ ...stash, claim });
    }
    return taken;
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
