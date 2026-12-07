"use client";

import * as Y from "yjs";
import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { isQuickTab } from "@/lib/quick/todo-id";
import { openDoc } from "@/lib/sync/docs";
import type { Stamp } from "@/lib/types";

/**
 * A quick note tab deleted for good elsewhere as it was put into another
 * (lib/quick/merge), as this device held it: all it had stored of it,
 * each edit with whether the server had it. Kept as the deletion is taken
 * in, where this device had written in it and not sent that: made a tab
 * of its own by lib/quick/rescue, if what was not sent changes what it
 * shows. Where it is put into another, a tab is copied as the device doing
 * it has it; what this one wrote and had not sent is not in it. What an
 * editor open in this window had not stored yet is among what was not sent.
 * Its files not sent yet wait while it is kept (lib/media/attachments
 * flushUploads), to go up as the new tab's.
 */
export type RescueStash = {
  noteId: string;
  snapshot: Uint8Array | null;
  updates: { data: Uint8Array; pushed: 0 | 1 }[];
  at: number;
  /** The window that took it up to make it a tab (lib/quick/rescue), and when: left alone by the others meanwhile. */
  claim?: { token: string; at: number };
  /** The tab made of it, once its id is chosen: the same one, taken up again. */
  tabId?: string;
  /** Its files not sent, staged again as that tab's: by the reference each had, the one it has there. */
  files?: Record<string, string>;
  /** Its body written into that tab. */
  written?: boolean;
};

/**
 * A tab this device put into another and asked the server to delete for
 * good: how far it had it as it copied it, and the stamp it was put in the
 * trash with. Kept until the deletion comes back, so that it is not kept
 * as a tab of its own here (what it held here is in the tab it went into),
 * and asked again by the repair pass while it does not.
 */
export type OwnPurge = { through: number; trashedAt: Stamp; at: number };

export const rescueKey = (noteId: string) => `${META.quickRescue}:${noteId}`;

export const ownPurges = () => getMeta<Record<string, OwnPurge>>(META.quickMergePurge, {});

/**
 * As a quick note tab's deletion for good is taken in, before what is
 * stored of it goes: kept (see {@link RescueStash}) where it was put into
 * another elsewhere and this device had written in it and not sent that.
 * One this device put into another itself is only let go of. Inside the
 * batch's transaction: storage alone. Whether it was kept.
 */
export async function stashUnsent(noteId: string, purgedFor: string | undefined): Promise<boolean> {
  if (!isQuickTab(noteId)) return false;
  const own = await ownPurges();
  if (own[noteId]) {
    await setMeta(
      META.quickMergePurge,
      Object.fromEntries(Object.entries(own).filter(([id]) => id !== noteId)),
    );
    return false;
  }
  if (purgedFor !== "merge") return false;
  const database = db();
  const rows = await database.updates.where("noteId").equals(noteId).toArray();
  const updates = rows.map((row) => ({ data: row.data, pushed: row.pushed }));
  // Open in an editor here: what it holds and has not stored yet, which
  // would go as its note does (sync/docs write).
  const live = openDoc(noteId);
  if (live) updates.push({ data: Y.encodeStateAsUpdate(live), pushed: 0 });
  if (!updates.some((update) => update.pushed === 0)) return false;
  const snapshot = await database.snapshots.get(noteId);
  // A tab is never locked: sealed parts are not a tab's to keep.
  if (snapshot?.iv || rows.some((row) => row.iv)) return false;
  const stash: RescueStash = {
    noteId,
    snapshot: snapshot?.data ?? null,
    updates,
    at: Date.now(),
  };
  await setMeta(rescueKey(noteId), stash);
  return true;
}
