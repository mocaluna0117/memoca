"use client";

import type { ConvexReactClient } from "convex/react";
import * as Y from "yjs";
import { api } from "@convex/_generated/api";
import { db, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import {
  appendQuickBodies,
  appendQuickBody,
  imageCount,
  imagesInPlace,
  prependParagraphs,
  removeBlocks,
} from "@/lib/quick/body";
import { type TabContent, contentOf } from "@/lib/quick/closed";
import { closeTab, loadTabs, restoreTab, showTab } from "@/lib/quick/draft";
import { type OwnPurge, ownPurges } from "@/lib/quick/rescue-stash";
import { readSaved } from "@/lib/quick/tabs";
import { wholeBody } from "@/lib/quick/todo";
import { TODO_TAB_ID } from "@/lib/quick/todo-id";
import { clockOffset } from "@/lib/sync/clock";
import type { SyncEngine } from "@/lib/sync/engine";
import {
  UPDATE_BYTE_LIMIT,
  acquireDoc,
  flushDoc,
  releaseDoc,
  withDetachedDoc,
  withStoredDoc,
} from "@/lib/sync/docs";
import { setNoteTrashed } from "@/lib/sync/mutations";
import type { Stamp } from "@/lib/types";
import { attachmentRefs, extractText } from "@/lib/sync/ydoc";

/**
 * Quick note tabs put together: what the chosen tabs hold goes at the end of
 * the one shown, in the order the tabs are, and the chosen tabs are deleted
 * for good. There is no 元に戻す: the dialog says so.
 *
 * Done online only, each step only once the one before it holds:
 *
 * 1. Each tab is fetched whole, checked (see {@link MergeRefusal}), read as
 *    storage holds it with what an open document has on top, and copied
 *    apart, the copy checked against it (its words, and each of its images
 *    with its reference). A tab not ready stops it all, nothing changed.
 * 2. What is added to the tab shown is written in one change, refused
 *    first if that change would be too large to send as one.
 * 3. That change is waited on until the server has it (each of its stored
 *    parts back from the server), for {@link STORED_WAIT_MS} at most. Not
 *    in time, or the tab shown closed meanwhile: what was added is taken
 *    out again, and nothing else is done.
 * 4. Only then are the chosen tabs closed (lib/quick/draft closeTab: to the
 *    trash, marked with what they held, lib/quick/closed). One changed since
 *    it was copied is left open, all of it still its own.
 * 5. And then deleted for good, the server told how far this device had
 *    each as it copied it: one another device has written in past that, or
 *    taken out of the trash, it does not delete (convex/trash.ts purge),
 *    and it is put back among the tabs here. One not deleted for want of
 *    the network is asked again by the repair pass (lib/vault/reconcile).
 *
 * What another device wrote in a chosen tab and had not sent is kept there
 * as a tab of its own (lib/quick/rescue), and what it sends after the tab
 * was closed opens it again (lib/quick/closed): put together, nothing is
 * in neither place. A tab's images stay its note's files, which the server
 * keeps while a note shows them (convex/trash.ts purgeNote), as the tab
 * shown now does: once what was added is on the server (step 3), it keeps
 * them until that tab has said which it shows, so that deleting the tab at
 * once takes none of them. What is added counts as written here
 * (lib/quick/written-here): the person put it there, and it is shown to
 * them as it is.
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
 * in a moment ago; an image of it is still going up, or not in place; one
 * is not here at all (another device's, not sent up yet, or one that never
 * went up); or what it holds would not come across whole (a body of a
 * shape this cannot copy).
 */
export type MergeRefusal =
  "locked" | "saved" | "incomplete" | "writing" | "uploading" | "imageMissing" | "unreadable";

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
  // Read once: the note it was saved to, its images and files, and whether it copies whole.
  const read = await withDetachedDoc(tabId, (doc) => ({
    saved: readSaved(doc),
    inPlace: imagesInPlace(doc),
    files: attachmentRefs(doc),
    whole: copiedWhole(doc, copyOf(doc)),
  })).catch(() => null);
  if (!read) return "incomplete";
  if (read.saved) {
    const saved = await database.notes.get(read.saved.noteId);
    return saved?.locked && !saved.purged ? "locked" : "saved";
  }
  if (!read.inPlace) return "uploading";
  const files = await filesUp(read.files);
  if (files) return files;
  return read.whole ? null : "unreadable";
}

/**
 * Whether each file a tab shows is up on the server, or why not: one
 * another device added and has not sent up yet would go, its tab deleted
 * for good, before it could, and the tab it went into would show nothing.
 */
async function filesUp(ids: readonly string[]): Promise<"uploading" | "imageMissing" | null> {
  if (ids.length === 0) return null;
  const rows = await db().attachments.bulkGet([...ids]);
  if (rows.some((row) => row && row.status !== "committed")) return "uploading";
  return rows.some((row) => !row) ? "imageMissing" : null;
}

/** How long, at most, what is added is waited on to be stored on the server. */
export const STORED_WAIT_MS = 20_000;

/**
 * How long a tab put into another is asked to be deleted for good again,
 * its deletion not seen here: past that, let go of (the server may never
 * have had it; what it held is in the tab it went into).
 */
export const OWN_PURGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Why nothing was put together, the tabs ready: not online (step 3 could
 * not be done); what would be added too large to send as one change; or
 * not known to be stored on the server in time (what was added is taken
 * out again).
 */
export type MergeFailure = "offline" | "tooLarge" | "notStored";

export type MergeResult =
  /** Done: `closed` the tabs put in and closed; `kept` those put in but left open (changed meanwhile, written in elsewhere, or not closed). */
  | { kind: "merged"; into: string; closed: string[]; kept: string[] }
  | { kind: "refused"; tabId: string; why: MergeRefusal }
  | { kind: "intoRefused"; why: MergeIntoRefusal }
  | { kind: "failed"; why: MergeFailure };

/** What the server is asked with: to delete tabs for good. */
export type Purger = Pick<ConvexReactClient, "mutation">;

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

/**
 * Where a tab's document has got to, what it took out included (a state
 * vector alone does not move for a deletion): changed since, it is not
 * what a copy taken then holds.
 */
const stateOf = (tabId: string) => withStoredDoc(tabId, (doc) => Y.snapshot(doc)).catch(() => null);

/** A tab's title, as its note has it now. */
const titleOf = async (tabId: string) => (await db().notes.get(tabId))?.title ?? "";

const same = (a: Y.Snapshot | null, b: Y.Snapshot | null) =>
  a !== null && b !== null && Y.equalSnapshots(a, b);

const sameStamp = (a: Stamp, b: Stamp) => a.t === b.t && a.d === b.d;

/** Whether the server can be asked now: the sync engine running, and the network there. */
function online(engine: SyncEngine | null): boolean {
  if (!engine) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  return engine.current.state !== "offline";
}

/** How large the one change adding the copies to a tab would be. */
function addedSize(doc: Y.Doc, copies: readonly Y.Doc[]): number {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(scratch);
    appendQuickBodies(copies, scratch);
    return Y.encodeStateAsUpdate(scratch, before).byteLength;
  } finally {
    scratch.destroy();
  }
}

/**
 * Whether the server has these stored parts (by localId): each back from
 * it, waited on until `until`. One gone before it came back was refused.
 */
async function storedOnServer(localIds: readonly number[], until: number): Promise<boolean> {
  const back = new Set<number>();
  for (;;) {
    const rows = await db().updates.bulkGet([...localIds]);
    rows.forEach((row, at) => {
      if (row?.pushed === 1) back.add(localIds[at]!);
    });
    if (localIds.every((id) => back.has(id))) return true;
    if (rows.some((row, at) => !row && !back.has(localIds[at]!))) return false;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Changes this device's own purges waiting to come back (see rescue-stash OwnPurge), one change at a time. */
function changeOwnPurges(
  change: (own: Record<string, OwnPurge>) => Record<string, OwnPurge>,
): Promise<void> {
  const database = db();
  return database.transaction("rw", database.meta, async () => {
    await setMeta(META.quickMergePurge, change(await ownPurges()));
  });
}

const forgetOwnPurges = (ids: readonly string[]) =>
  ids.length === 0
    ? Promise.resolve()
    : changeOwnPurges((own) =>
        Object.fromEntries(Object.entries(own).filter(([id]) => !ids.includes(id))),
      );

/**
 * Asks the server to delete these tabs for good, as they were put into
 * another: a round at a time, while one gets anywhere. Those it did not
 * delete for having been written in elsewhere, or taken out of the trash.
 */
async function askPurge(
  client: Purger,
  asked: Readonly<Record<string, OwnPurge>>,
): Promise<string[]> {
  const device = await deviceId();
  const kept: string[] = [];
  let ids = Object.keys(asked);
  while (ids.length > 0) {
    const result = await client.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ids,
      trashedAt: Object.fromEntries(ids.map((id) => [id, asked[id]!.trashedAt])),
      seen: Object.fromEntries(
        ids.map((id) => [id, { through: asked[id]!.through, deviceId: device }]),
      ),
    });
    kept.push(...result.kept);
    // None of them reached: the repair pass asks again.
    if (result.left.length === 0 || result.left.length >= ids.length) break;
    ids = result.left;
  }
  return kept;
}

/**
 * Puts the tabs `from` (in the order given: the tabs') into the tab `into`,
 * and deletes them for good (see above).
 */
export async function mergeTabs(
  userKey: string,
  into: string,
  from: readonly string[],
  engine: () => SyncEngine | null,
  client: Purger,
): Promise<MergeResult> {
  const chosen = from.filter((id) => id !== into && id !== TODO_TAB_ID);
  if (!online(engine())) return { kind: "failed", why: "offline" };
  await Promise.all([into, ...chosen].map((id) => wholeBody(id, engine)));

  // How far this device has each from the server, read before anything of
  // it is: what is looked at and copied below is never less than that, and
  // what comes in meanwhile is past it, which the server then does not
  // delete (convex/trash.ts purge).
  const throughs = new Map<string, number>();
  for (const id of chosen) throughs.set(id, (await db().bodies.get(id))?.throughSeq ?? 0);

  const intoRefusal = await cannotMergeInto(into);
  if (intoRefusal) return { kind: "intoRefused", why: intoRefusal };
  const now = Date.now();
  for (const id of chosen) {
    const why = await cannotMerge(id, now);
    if (why) return { kind: "refused", tabId: id, why };
  }

  // Each copied apart, and checked, before anything is written (its images
  // again, as the copy has them); with where it had got to, to see whether
  // it changes before it is closed.
  const copies: {
    id: string;
    copy: Y.Doc;
    state: Y.Snapshot;
    through: number;
    content: TabContent;
    title: string;
  }[] = [];
  for (const id of chosen) {
    // Its title, which goes with the tab: put in as the first line of what it adds.
    const title = await titleOf(id);
    const read = await withStoredDoc(id, (doc) => {
      const copy = copyOf(doc);
      if (!copiedWhole(doc, copy)) return null;
      return {
        copy,
        state: Y.snapshot(doc),
        content: contentOf(doc),
        inPlace: imagesInPlace(doc),
        files: attachmentRefs(doc),
      };
    }).catch(() => null);
    if (!read) return { kind: "refused", tabId: id, why: "unreadable" };
    const files = read.inPlace ? await filesUp(read.files) : "uploading";
    if (files) return { kind: "refused", tabId: id, why: files };
    if (title.trim() !== "") prependParagraphs(read.copy, [title.trim()]);
    copies.push({
      id,
      through: throughs.get(id)!,
      copy: read.copy,
      state: read.state,
      content: read.content,
      title,
    });
  }
  if (!(await holdsOwn(into)) && copies.every(({ copy }) => wordsOf(copy) === "")) {
    return { kind: "intoRefused", why: "empty" };
  }
  // Too large to send as one change, it would never go, and the tabs would.
  const size = await withStoredDoc(into, (doc) =>
    addedSize(
      doc,
      copies.map(({ copy }) => copy),
    ),
  );
  if (size >= UPDATE_BYTE_LIMIT) return { kind: "failed", why: "tooLarge" };

  const order = (await loadTabs(userKey)).ids;
  // Closed elsewhere meanwhile, or never made: what is written into it would
  // go with it (sync/docs drops edits to a note not here).
  if (!(await there(into))) return { kind: "intoRefused", why: "gone" };
  const doc = await acquireDoc(into);
  let added: string[] = [];
  let stored = false;
  try {
    const database = db();
    const before = new Set(await database.updates.where("noteId").equals(into).primaryKeys());
    added = appendQuickBodies(
      copies.map(({ copy }) => copy),
      doc,
    );
    await flushDoc(into);
    const written = (await database.updates.where("noteId").equals(into).primaryKeys()).filter(
      (id) => !before.has(id),
    );
    // On the server, and the tab still there as it is: or closed elsewhere
    // meanwhile, taking what was added with it. Nothing added (empty tabs
    // chosen), nothing to wait on.
    stored =
      (added.length === 0 ||
        (written.length > 0 && (await storedOnServer(written, Date.now() + STORED_WAIT_MS)))) &&
      (await there(into));
  } finally {
    // Not stored: taken out again, the tabs left as they were.
    if (!stored && added.length > 0) {
      removeBlocks(doc, added);
      await flushDoc(into).catch(() => undefined);
    }
    await releaseDoc(into);
  }
  if (!stored) {
    return (await there(into))
      ? { kind: "failed", why: "notStored" }
      : { kind: "intoRefused", why: "gone" };
  }

  const closed: string[] = [];
  const kept: string[] = [];
  const asked: Record<string, OwnPurge> = {};
  /** Each tab closed to be deleted, as it was once closed: written in since, it is not. */
  const closedAs = new Map<string, Y.Snapshot | null>();
  for (const { id, state, through, content, title } of copies) {
    // Changed since it was copied (its title too): left open, all of it still its own.
    if (!same(state, await stateOf(id)) || (await titleOf(id)) !== title) {
      kept.push(id);
      continue;
    }
    try {
      await closeTab(userKey, id);
    } catch {
      // Looked at below: closed or not.
    }
    const note = await db().notes.get(id);
    if (!note) {
      // Opened a moment ago, its note not made yet: nothing in it, nothing to delete.
      closed.push(id);
    } else if (!note.purged && note.deletedAt !== null) {
      closed.push(id);
      // With what was copied: written in after this, in a moment not seen
      // here, it is kept as a tab of its own as the deletion comes back
      // (lib/quick/rescue-stash).
      asked[id] = { through, trashedAt: note.ts.trash, at: Date.now(), content };
      closedAs.set(id, await stateOf(id));
    } else {
      kept.push(id);
    }
  }

  // Written in since it was closed (in another window of this device, say):
  // not deleted, back among the tabs below with those written in elsewhere.
  const changed: string[] = [];
  for (const id of Object.keys(asked)) {
    if (!same(closedAs.get(id) ?? null, await stateOf(id))) {
      changed.push(id);
      delete asked[id];
    }
  }

  if (Object.keys(asked).length > 0 || changed.length > 0) {
    // Kept first: as the deletion comes back, this device does not keep
    // what it holds of them as tabs of their own (lib/quick/rescue-stash).
    await changeOwnPurges((own) => ({ ...own, ...asked }));
    const written =
      Object.keys(asked).length > 0
        ? await askPurge(client, asked).catch(() => [] as string[])
        : [];
    await forgetOwnPurges(written);
    written.push(...changed);
    // Written in elsewhere, or out of the trash: back among the tabs, after
    // those it came after (one not among this device's, only out of the trash).
    for (const id of written) {
      const was = order.indexOf(id);
      const now = (await loadTabs(userKey)).ids;
      const at =
        was < 0
          ? -1
          : now.filter((other) => order.indexOf(other) < was && order.includes(other)).length;
      await restoreTab(userKey, id, at).catch(() => undefined);
      closed.splice(closed.indexOf(id), 1);
      kept.push(id);
    }
  }
  // Closing may have shown another: the one written into stays shown.
  await showTab(userKey, into).catch(() => undefined);
  return { kind: "merged", into, closed, kept };
}

/**
 * The tabs this device put into another and has not seen deleted for good
 * yet: asked again (the network failed as they were, say). One no longer in
 * the trash as it was put there (opened again, lib/quick/closed), gone
 * already, or asked for longer than {@link OWN_PURGE_MS} is let go of; one
 * the server does not delete, written in elsewhere, is taken out of the
 * trash.
 */
export async function settleMergePurges(client: Purger): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const own = await ownPurges();
  const asked: Record<string, OwnPurge> = {};
  const done: string[] = [];
  for (const [id, entry] of Object.entries(own)) {
    const note = await db().notes.get(id);
    if (
      Date.now() - entry.at > OWN_PURGE_MS ||
      !note ||
      note.purged ||
      note.deletedAt === null ||
      !sameStamp(note.ts.trash, entry.trashedAt)
    ) {
      done.push(id);
      continue;
    }
    asked[id] = entry;
  }
  await forgetOwnPurges(done);
  if (Object.keys(asked).length === 0) return;
  const written = await askPurge(client, asked);
  await forgetOwnPurges(written);
  for (const id of written) await setNoteTrashed(id, false);
}
