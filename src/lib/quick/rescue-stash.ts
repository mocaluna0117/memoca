"use client";

import { uuidv7 } from "uuidv7";
import * as Y from "yjs";
import { db, getMeta, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import { type TabContent, closedHereAsIs, contentOf, sameContent } from "@/lib/quick/closed";
import { isQuickTab } from "@/lib/quick/todo-id";
import { openDoc } from "@/lib/sync/docs";
import type { Stamp } from "@/lib/types";

/**
 * A quick note tab deleted for good elsewhere as it was put into another
 * (lib/quick/merge), as this device held it: all it had stored of it,
 * each edit with whether the server had it. Kept as the deletion is taken
 * in, and made a tab of its own by lib/quick/rescue if what this device
 * wrote in it and had not sent changes what it shows. Where it is put into
 * another, a tab is copied as the device doing it has it; what this one
 * wrote and had not sent is not in it. What an editor open in this window
 * had not stored yet is among what was not sent; what one open in another
 * window stores after the deletion is added to it (see {@link appendLate}),
 * and so is an image still being made ready then (see {@link holdTab}).
 * Its files not sent yet wait while it is kept (lib/media/attachments
 * flushUploads), to go up as the new tab's.
 */
export type RescueStash = {
  noteId: string;
  snapshot: Uint8Array | null;
  updates: { data: Uint8Array; pushed: 0 | 1 }[];
  /** When it was kept, or last written in since. */
  at: number;
  /** The window that took it up to make it a tab (lib/quick/rescue), and when: left alone by the others meanwhile. */
  claim?: { token: string; at: number };
  /** The tab made of it, once its id is chosen: the same one, taken up again. */
  tabId?: string;
  /** Its files not sent, staged again as that tab's: by the reference each had, the one it has there. */
  files?: Record<string, string>;
  /** Its body being written into that tab: nothing written in it is taken any more. */
  closed?: boolean;
  /** Its body written into that tab. */
  written?: boolean;
  /**
   * Put into another by this device itself, holding this as it was copied:
   * made a tab of its own only if what this device holds says otherwise
   * (written in after it was copied, in another window, say), whether the
   * server had that or not.
   */
  copied?: TabContent;
  /**
   * Closed here (in the trash, by this device's mark): made a tab of its own
   * in the trash, as the person here left it, not among the tabs.
   */
  closedHere?: boolean;
};

/**
 * A tab this device put into another and asked the server to delete for
 * good: how far it had it as it copied it, and the stamp it was put in the
 * trash with. Kept until the deletion comes back, so that it is not kept
 * as a tab of its own here (what it held here is in the tab it went into),
 * and asked again by the repair pass while it does not.
 */
export type OwnPurge = {
  through: number;
  trashedAt: Stamp;
  at: number;
  /** What it held as it was copied (not kept by a version before this). */
  content?: TabContent;
};

export const rescueKey = (noteId: string) => `${META.quickRescue}:${noteId}`;

/** How long a window's hold on a tab (see {@link holdTab}) counts, at most: one that went away without letting go. */
export const HOLD_MS = 5 * 60 * 1000;

const holdPrefix = (noteId: string) => `${META.quickRescueHold}:${noteId}:`;

export const ownPurges = () => getMeta<Record<string, OwnPurge>>(META.quickMergePurge, {});

/** How long a tab deleted for good is remembered so (see {@link purgedTabs}): as long as one just made may have no note. */
const PURGED_KEPT_MS = 15 * 60 * 1000;

/**
 * Remembers a quick note tab deleted for good, as that is taken in (inside
 * the batch's transaction): see {@link purgedTabs}.
 */
export async function rememberPurgedTab(noteId: string, now = Date.now()): Promise<void> {
  if (!isQuickTab(noteId)) return;
  const kept = await getMeta<Record<string, number>>(META.quickTabsPurged, {});
  const fresh = Object.entries(kept).filter(([, at]) => now - at < PURGED_KEPT_MS);
  await setMeta(META.quickTabsPurged, Object.fromEntries([...fresh, [noteId, now]]));
}

/**
 * Quick note tabs deleted for good lately, as this device took that in: a
 * tab of these with no note is gone, not one just made whose note is yet
 * to be (lib/quick/draft goneTabs). Shown on, it would be written in where
 * nothing is kept, and its note made again here.
 */
export async function purgedTabs(now = Date.now()): Promise<Set<string>> {
  const kept = await getMeta<Record<string, number>>(META.quickTabsPurged, {});
  return new Set(
    Object.entries(kept)
      .filter(([, at]) => now - at < PURGED_KEPT_MS)
      .map(([id]) => id),
  );
}

/**
 * As a quick note tab's deletion for good is taken in, before what is
 * stored of it goes: kept (see {@link RescueStash}) where it was put into
 * another elsewhere and this device holds anything of it, sent or not:
 * whether what was not sent changes what it shows is told once nothing is
 * being written in it any more (lib/quick/rescue). One this device put
 * into another itself is only let go of. Inside the batch's transaction:
 * storage alone. Whether it was kept.
 */
export async function stashUnsent(noteId: string, purgedFor: string | undefined): Promise<boolean> {
  if (!isQuickTab(noteId)) return false;
  const own = await ownPurges();
  const mine = own[noteId];
  if (mine) {
    await setMeta(
      META.quickMergePurge,
      Object.fromEntries(Object.entries(own).filter(([id]) => id !== noteId)),
    );
    // Put into another here, as it was copied: what it holds here, unless
    // it was written in after that (in a moment the merge could not see).
    if (!mine.content) return false;
  } else if (purgedFor !== "merge") return false;
  const database = db();
  // Kept already (the deletion taken in again): as it is, with how far it
  // has been made a tab.
  if (await database.meta.get(rescueKey(noteId))) return true;
  const rows = await database.updates.where("noteId").equals(noteId).toArray();
  const updates = rows.map((row) => ({ data: row.data, pushed: row.pushed }));
  // Open in an editor here: what it holds and has not stored yet, which
  // would go as its note does (sync/docs write).
  const live = openDoc(noteId);
  if (live) updates.push({ data: Y.encodeStateAsUpdate(live), pushed: 0 });
  const snapshot = await database.snapshots.get(noteId);
  if (!snapshot && updates.length === 0) return false;
  // A tab is never locked: sealed parts are not a tab's to keep.
  if (snapshot?.iv || rows.some((row) => row.iv)) return false;
  const note = await database.notes.get(noteId);
  let closedHere = false;
  const doc = new Y.Doc();
  try {
    if (snapshot) Y.applyUpdate(doc, snapshot.data);
    for (const update of updates) Y.applyUpdate(doc, update.data);
    if (mine?.content) {
      if (sameContent(mine.content, contentOf(doc))) return false;
    } else if (note) {
      // Closed here, and nothing written in it since: let go of by the
      // person here, so what was not sent of it is kept in the trash, as
      // they left it, not among the tabs.
      closedHere = closedHereAsIs(doc, note, await deviceId());
    }
  } catch {
    // Not read: kept, as ever.
  } finally {
    doc.destroy();
  }
  const stash: RescueStash = {
    noteId,
    snapshot: snapshot?.data ?? null,
    updates,
    at: Date.now(),
    ...(mine?.content ? { copied: mine.content } : {}),
    ...(closedHere ? { closedHere: true } : {}),
  };
  await setMeta(rescueKey(noteId), stash);
  return true;
}

/**
 * An edit stored in a quick note tab after its deletion for good was taken
 * in (by an editor in another window of this device, or an image made
 * ready since, lib/sync/docs write): added to what was kept of it, while
 * its body is still to be written into the tab made of it. Whether it was.
 */
export async function appendLate(noteId: string, data: Uint8Array): Promise<boolean> {
  if (!isQuickTab(noteId)) return false;
  const database = db();
  return database.transaction("rw", database.meta, async () => {
    const row = await database.meta.get(rescueKey(noteId));
    const stash = row?.value as RescueStash | undefined;
    if (!stash || stash.closed) return false;
    await database.meta.put({
      key: rescueKey(noteId),
      value: {
        ...stash,
        updates: [...stash.updates, { data, pushed: 0 }],
        at: Date.now(),
      } satisfies RescueStash,
    });
    return true;
  });
}

/**
 * Holds a quick note tab, while an image is made ready for it in this
 * window: deleted for good meanwhile, put into another elsewhere, what was
 * kept of it is not made a tab until the image is put in (lib/quick/rescue
 * waits for it). Let go of with what this returns; never for longer than
 * {@link HOLD_MS}.
 */
export async function holdTab(noteId: string): Promise<() => Promise<void>> {
  if (!isQuickTab(noteId)) return async () => {};
  const key = `${holdPrefix(noteId)}${uuidv7()}`;
  await setMeta(key, Date.now());
  return async () => {
    const database = db();
    await database.transaction("rw", database.meta, async () => {
      await database.meta.delete(key);
      // What it put in is stored a moment later (an editor's next save):
      // waited for from now (lib/quick/rescue).
      const row = await database.meta.get(rescueKey(noteId));
      const stash = row?.value as RescueStash | undefined;
      if (stash && !stash.closed) {
        await database.meta.put({ key: rescueKey(noteId), value: { ...stash, at: Date.now() } });
      }
    });
  };
}

/** Whether a window holds the tab now (see {@link holdTab}). Holds past {@link HOLD_MS} are let go of. */
export async function heldNow(noteId: string, now = Date.now()): Promise<boolean> {
  const rows = await db().meta.where("key").startsWith(holdPrefix(noteId)).toArray();
  const fresh = (value: unknown) => typeof value === "number" && now - value < HOLD_MS;
  const stale = rows.filter((row) => !fresh(row.value)).map((row) => row.key);
  if (stale.length > 0) await db().meta.bulkDelete(stale);
  return rows.some((row) => fresh(row.value));
}
