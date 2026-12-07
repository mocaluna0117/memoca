import "fake-indexeddb/auto";
import type { ConvexReactClient } from "convex/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { db, getMeta, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
// Loaded by the sync engine only when it gets round to them, which can be
// after a test is over: loaded here, before any test, instead.
import { flushUploads, refFor, stageUpload } from "@/lib/media/attachments";
import "@/lib/media/report-refs";
import "@/lib/search/yomi";
import "@/lib/sync/mutations";
import "@/lib/sync/versions";
import "@/lib/quick/closed";
import "@/lib/quick/rescue";
import { appendBlocks, appendParagraphs, imageUrls } from "@/lib/quick/body";
import { closeTab, openTab } from "@/lib/quick/draft";
import { QUIET_MS, settleRescues } from "@/lib/quick/rescue";
import { contentOf } from "@/lib/quick/closed";
import {
  type RescueStash,
  appendLate,
  holdTab,
  ownPurges,
  rescueKey,
} from "@/lib/quick/rescue-stash";
import { makeTabNote, readSaved, writeSaved } from "@/lib/quick/tabs";
import { QUICK_TAB_PREFIX } from "@/lib/quick/todo-id";
import { applyBatch } from "@/lib/sync/apply";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { SyncEngine } from "@/lib/sync/engine";
import { createNote } from "@/lib/sync/mutations";
import { extractText } from "@/lib/sync/ydoc";
import { fakeConvex } from "./helpers/fake-convex";
import { seedInbox } from "./helpers/seed";

const ME = "user-1";
const WAIT = { timeout: 10_000 };
/** Once nothing has been written in what was kept for a while: when it is made a tab. */
const later = () => Date.now() + QUIET_MS + 1;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.userKey, ME);
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
});

const engines: SyncEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.restoreAllMocks();
});

/** Lines written in a tab here, stored; `sent`: the server has them (back from it). */
async function write(tabId: string, lines: string[], sent: boolean): Promise<void> {
  const doc = await acquireDoc(tabId);
  try {
    appendParagraphs(doc, lines);
    await flushDoc(tabId);
  } finally {
    await releaseDoc(tabId);
  }
  if (sent) {
    const rows = await db().updates.where("noteId").equals(tabId).toArray();
    await db().updates.bulkPut(
      rows.map((row) => ({ ...row, data: new Uint8Array(row.data), pushed: 1 as const })),
    );
    await db().outbox.clear();
  }
}

/** A tab with these lines in it, all of them on the server. */
async function tab(lines: string[]): Promise<string> {
  const tabId = (await openTab(ME))!;
  await makeTabNote(tabId);
  await write(tabId, lines, true);
  return tabId;
}

/** The pull bringing a tab's deletion for good: put into another elsewhere, or not. */
const purgeOf = (noteId: string, purgedFor?: "merge") => ({
  headSeq: 60,
  cursor: 60,
  complete: true,
  serverTime: Date.now(),
  folders: [],
  notes: [
    {
      ...(undefined as never as object),
      noteId,
      folderId: null,
      kind: "quick",
      title: null,
      preview: null,
      pinned: false,
      sortKey: "a",
      locked: false,
      keyEpoch: 0,
      deletedAt: 1,
      purged: true,
      purgedFor,
      lastUpdateSeq: 0,
      snapshotSeq: 0,
      ts: {
        title: { t: 0, d: "" },
        preview: { t: 0, d: "" },
        place: { t: 0, d: "" },
        pin: { t: 0, d: "" },
        trash: { t: 1, d: "x" },
        lock: { t: 0, d: "" },
      },
      seq: 60,
      updatedAt: 0,
    },
  ],
  updates: [],
  snapshots: [],
  attachments: [],
});

/** Put into another by this device, holding what it holds now (as lib/quick/merge keeps it). */
async function ownPurge(tabId: string): Promise<void> {
  const content = await withDetachedDoc(tabId, contentOf);
  await setMeta(META.quickMergePurge, {
    [tabId]: { through: 0, trashedAt: { t: 1, d: "x" }, at: Date.now(), content },
  });
}

/** The tabs' notes here other than these. */
const otherTabs = async (...not: string[]) =>
  (await db().notes.where("noteId").startsWith(QUICK_TAB_PREFIX).toArray()).filter(
    (note) => !not.includes(note.noteId),
  );

describe("a tab put into another elsewhere and deleted for good, as that is taken in", () => {
  test("what was written in it here and not sent: kept, and made a tab of its own", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);

    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([id]);
    expect(await db().notes.get(id)).toBeUndefined();
    expect(await db().updates.where("noteId").equals(id).count()).toBe(0);

    const made = await settleRescues(later());
    expect(made).toHaveLength(1);
    const text = await withDetachedDoc(made[0]!, extractText);
    expect(text).toContain("牛乳");
    expect(text).toContain("オフラインで書いた");
    // Shown among the tabs: its note has what it says.
    expect((await db().notes.get(made[0]!))!.preview).toContain("牛乳");
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("nothing written here and not sent: kept a while (for what another window stores yet), then let go of", async () => {
    const id = await tab(["牛乳"]);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([id]);
    expect(await settleRescues(later())).toEqual([]);
    expect(await otherTabs()).toHaveLength(0);
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("not held here at all: nothing kept", async () => {
    const { rescued } = await applyBatch(purgeOf(`${QUICK_TAB_PREFIX}elsewhere`, "merge") as never);
    expect(rescued).toEqual([]);
  });

  test("closed here, nothing written in it since (its close mark alone not sent): let go of at once", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([]);
    expect(await settleRescues(later())).toEqual([]);
    expect(await otherTabs()).toHaveLength(0);
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("written in here offline, then thrown away here (×): not kept, never back as a tab", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["やっぱり要らない下書き"], false);
    await closeTab(ME, id);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([]);
    expect(await settleRescues(later())).toEqual([]);
    expect(await otherTabs()).toHaveLength(0);
  });

  test("put into another here, then written in here before the deletion came back (sent or not): kept, and made a tab", async () => {
    const id = await tab(["牛乳"]);
    await ownPurge(id);
    // In another window, in the moment the merge could not see: sent, even.
    await write(id, ["まとめたあとに書いた"], true);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([id]);
    expect(await ownPurges()).toEqual({});
    const made = await settleRescues(later());
    expect(made).toHaveLength(1);
    expect(await withDetachedDoc(made[0]!, extractText)).toContain("まとめたあとに書いた");
    expect((await db().notes.get(made[0]!))!.deletedAt).toBeNull();
  });

  test("put into another here, nothing written in it since: kept a while, then let go of, its words in the tab it went into", async () => {
    const id = await tab(["牛乳"]);
    await ownPurge(id);
    await applyBatch(purgeOf(id, "merge") as never);
    expect(await ownPurges()).toEqual({});
    expect(await settleRescues(later())).toEqual([]);
    expect(await otherTabs()).toHaveLength(0);
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("put into another here, then written in by another window after the deletion came back: kept, and made a tab", async () => {
    const id = await tab(["牛乳"]);
    await ownPurge(id);
    // Open in that window, as it was.
    const late = new Y.Doc();
    Y.applyUpdate(late, await withDetachedDoc(id, (doc) => Y.encodeStateAsUpdate(doc)));
    await applyBatch(purgeOf(id, "merge") as never);
    // That window's editor stores what it typed, the note gone here (sync/docs write).
    const before = Y.encodeStateVector(late);
    appendParagraphs(late, ["消えた直後に書いた"]);
    expect(await appendLate(id, Y.encodeStateAsUpdate(late, before))).toBe(true);
    const made = await settleRescues(later());
    expect(made).toHaveLength(1);
    expect(await withDetachedDoc(made[0]!, extractText)).toContain("消えた直後に書いた");
  });

  test("put into another here by a version that kept no copy of what it held: let go of, as before", async () => {
    const id = await tab(["牛乳"]);
    await setMeta(META.quickMergePurge, {
      [id]: { through: 0, trashedAt: { t: 1, d: "x" }, at: Date.now() },
    });
    await write(id, ["まとめたあとに書いた"], true);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([]);
  });

  test("closed here, then written in here again before the deletion came: kept, and made a tab", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
    // Written in the closed tab (an image finishing in it, say), not sent.
    await write(id, ["閉じたあとに入った行"], false);
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([id]);
    const made = await settleRescues(later());
    expect(made).toHaveLength(1);
    expect(await withDetachedDoc(made[0]!, extractText)).toContain("閉じたあとに入った行");
  });

  test("its edits still queued (set aside by an older version, held back by the server): go, kept in what was kept", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["古い版で書いた"], false);
    await db().outbox.toCollection().modify({ stuck: 1, lastError: "tooLarge" });
    expect(await db().outbox.count()).toBeGreaterThan(0);
    await applyBatch(purgeOf(id, "merge") as never);
    expect(await db().outbox.count()).toBe(0);
    const [made] = await settleRescues(later());
    expect(await withDetachedDoc(made!, extractText)).toContain("古い版で書いた");
  });

  test("deleted for good otherwise (not put into another): goes, as before", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    const { rescued } = await applyBatch(purgeOf(id) as never);
    expect(rescued).toEqual([]);
    expect(await db().updates.where("noteId").equals(id).count()).toBe(0);
  });

  test("one this device put into another itself: not kept (it is in that tab), and let go of", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["まとめた端末で書いた"], false);
    await setMeta(META.quickMergePurge, {
      [id]: { through: 0, trashedAt: { t: 1, d: "x" }, at: 1 },
    });
    const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
    expect(rescued).toEqual([]);
    expect(await getMeta(META.quickMergePurge, null)).toEqual({});
  });

  test("saved to a note locked now: not made a tab (what it holds is that note's)", async () => {
    const id = await tab(["口座"]);
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    const doc = await acquireDoc(id);
    writeSaved(doc, { noteId, text: "口座", folderId: null, images: [] });
    appendParagraphs(doc, ["書き足した"]);
    await flushDoc(id);
    await releaseDoc(id);
    await db().notes.update(noteId, { locked: true });
    await applyBatch(purgeOf(id, "merge") as never);
    expect(await settleRescues(later())).toEqual([]);
    expect(await otherTabs(noteId)).toHaveLength(0);
  });
});

describe("what else a tab deleted so held here", () => {
  test("an image pasted here and not sent up: goes up as the new tab's, its body pointing at it", async () => {
    const id = await tab(["牛乳"]);
    // Pasted offline: staged, its block written, neither sent.
    const ref = await stageUpload({
      noteId: id,
      file: new File([], "写真.webp", { type: "image/webp" }),
      prepared: { blob: new Blob([new Uint8Array(10)]), mime: "image/webp", width: 1, height: 1 },
    });
    const doc = await acquireDoc(id);
    appendBlocks(doc, [{ kind: "image", url: ref, name: "写真.webp" }]);
    await flushDoc(id);
    await releaseDoc(id);

    await applyBatch(purgeOf(id, "merge") as never);
    // Meanwhile, the upload pass: the file waits (its note is gone), asking nothing.
    const server = fakeConvex({});
    await flushUploads(server.client);
    expect(server.calls).toHaveLength(0);
    expect(await db().pendingUploads.where("noteId").equals(id).count()).toBe(1);

    const [made] = await settleRescues(later());
    const waiting = await db().pendingUploads.toArray();
    expect(waiting.map((item) => item.noteId)).toEqual([made]);
    expect(await withDetachedDoc(made!, imageUrls)).toEqual([refFor(waiting[0]!.attachmentId)]);
    expect((await db().attachments.get(waiting[0]!.attachmentId))?.noteId).toBe(made);
  });

  test("the note it was saved to (not locked): the new tab follows it too", async () => {
    const id = await tab(["メモ"]);
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    const doc = await acquireDoc(id);
    writeSaved(doc, { noteId, text: "メモ", folderId: null, images: [] });
    appendParagraphs(doc, ["保存したあとに書いた"]);
    await flushDoc(id);
    await releaseDoc(id);
    await applyBatch(purgeOf(id, "merge") as never);
    const [made] = await settleRescues(later());
    expect(await withDetachedDoc(made!, readSaved)).toMatchObject({ noteId });
  });

  test("what an editor open here had not stored yet: kept with it", async () => {
    const id = await tab(["牛乳"]);
    const open = await acquireDoc(id);
    try {
      appendParagraphs(open, ["まだ保存していない"]);
      const { rescued } = await applyBatch(purgeOf(id, "merge") as never);
      expect(rescued).toEqual([id]);
    } finally {
      await releaseDoc(id);
    }
    const [made] = await settleRescues(later());
    expect(await withDetachedDoc(made!, extractText)).toContain("まだ保存していない");
  });

  test("written in after the deletion was taken in (in another window, say): added, and waited for", async () => {
    // Everything sent; an editor open on it, as one in another window is.
    const id = await tab(["牛乳"]);
    const open = await acquireDoc(id);
    try {
      expect((await applyBatch(purgeOf(id, "merge") as never)).rescued).toEqual([id]);
      // Stored by that editor after the deletion: its note is gone.
      appendParagraphs(open, ["あとから保存された"]);
      await flushDoc(id);
    } finally {
      await releaseDoc(id);
    }
    // Written in a moment ago: not yet.
    expect(await settleRescues()).toEqual([]);
    expect(await getMeta(rescueKey(id), null)).not.toBeNull();
    const [made] = await settleRescues(later());
    const text = await withDetachedDoc(made!, extractText);
    expect(text).toContain("牛乳");
    expect(text).toContain("あとから保存された");
  });

  test("an image being made ready as the deletion came in: waited for, then goes up as the new tab's", async () => {
    const id = await tab(["牛乳"]);
    const open = await acquireDoc(id);
    // Being made ready, in some window of this device.
    const release = await holdTab(id);
    try {
      await applyBatch(purgeOf(id, "merge") as never);
      // However long it takes: not made a tab meanwhile.
      expect(await settleRescues(later() + 60_000)).toEqual([]);
      // Made ready: staged for the tab (its note gone), and put in its block.
      const ref = await stageUpload({
        noteId: id,
        file: new File([], "写真.webp", { type: "image/webp" }),
        prepared: { blob: new Blob([new Uint8Array(10)]), mime: "image/webp", width: 1, height: 1 },
      });
      appendBlocks(open, [{ kind: "image", url: ref, name: "写真.webp" }]);
      await release();
      // Let go of a moment ago: what it put in is stored a moment later.
      expect(await settleRescues()).toEqual([]);
      await flushDoc(id);
    } finally {
      await releaseDoc(id);
    }
    const [made] = await settleRescues(later());
    const waiting = await db().pendingUploads.toArray();
    expect(waiting.map((item) => item.noteId)).toEqual([made]);
    expect(await withDetachedDoc(made!, imageUrls)).toEqual([refFor(waiting[0]!.attachmentId)]);
  });

  /**
   * As the rescue makes its new tab (claimed, not yet closed): `meanwhile`
   * done by another window, once.
   */
  function whileMaking(id: string, meanwhile: () => Promise<void>) {
    const notes = db().notes;
    const get = notes.get.bind(notes);
    let done = false;
    return vi.spyOn(notes, "get").mockImplementation((async (key: string) => {
      if (!done && typeof key === "string" && key.startsWith(QUICK_TAB_PREFIX) && key !== id) {
        done = true;
        await meanwhile();
      }
      return get(key);
    }) as never);
  }

  test("an image put in by another window as the new tab is being made: in it, going up as its own", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    const open = await acquireDoc(id);
    try {
      await applyBatch(purgeOf(id, "merge") as never);
      const spy = whileMaking(id, async () => {
        const ref = await stageUpload({
          noteId: id,
          file: new File([], "写真.webp", { type: "image/webp" }),
          prepared: {
            blob: new Blob([new Uint8Array(10)]),
            mime: "image/webp",
            width: 1,
            height: 1,
          },
        });
        appendBlocks(open, [{ kind: "image", url: ref, name: "写真.webp" }]);
        await flushDoc(id);
      });
      const [made] = await settleRescues(later());
      spy.mockRestore();
      const waiting = await db().pendingUploads.toArray();
      expect(waiting.map((item) => item.noteId)).toEqual([made]);
      expect(await withDetachedDoc(made!, imageUrls)).toEqual([refFor(waiting[0]!.attachmentId)]);
    } finally {
      await releaseDoc(id);
    }
  });

  test("an image begun in another window as the new tab is being made: waited for", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    await applyBatch(purgeOf(id, "merge") as never);
    let release: (() => Promise<void>) | undefined;
    const spy = whileMaking(id, async () => {
      release = await holdTab(id);
    });
    expect(await settleRescues(later())).toEqual([]);
    spy.mockRestore();
    // Let go of: made once nothing is written for a moment.
    await release!();
    expect(await settleRescues()).toEqual([]);
    expect(await settleRescues(later())).toHaveLength(1);
    expect(await otherTabs(id)).toHaveLength(1);
  });

  test("the deletion taken in again: what was kept stays as it is", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    await applyBatch(purgeOf(id, "merge") as never);
    const key = rescueKey(id);
    const kept = (await getMeta<RescueStash | null>(key, null))!;
    await setMeta(key, { ...kept, tabId: "quick-tab-made" });
    await applyBatch(purgeOf(id, "merge") as never);
    expect((await getMeta<RescueStash | null>(key, null))!.tabId).toBe("quick-tab-made");
  });

  test("held by a window that went away long ago: not waited for", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    await holdTab(id);
    await applyBatch(purgeOf(id, "merge") as never);
    expect(await settleRescues(later())).toEqual([]);
    expect(await settleRescues(Date.now() + 6 * 60_000)).toHaveLength(1);
  });

  test("written in once its body is being written into the new tab: not taken any more", async () => {
    const id = await tab(["牛乳"]);
    const open = await acquireDoc(id);
    try {
      await applyBatch(purgeOf(id, "merge") as never);
      const key = rescueKey(id);
      const kept = (await getMeta<RescueStash | null>(key, null))!;
      await setMeta(key, { ...kept, closed: true });
      appendParagraphs(open, ["遅すぎた"]);
      await flushDoc(id);
      expect((await getMeta<RescueStash | null>(key, null))!.updates).toHaveLength(
        kept.updates.length,
      );
    } finally {
      await releaseDoc(id);
    }
  });

  test("taken up by one window: not made again by another meanwhile", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    await applyBatch(purgeOf(id, "merge") as never);
    const [first, second] = await Promise.all([settleRescues(later()), settleRescues(later())]);
    expect([...first, ...second]).toHaveLength(1);
    expect(await settleRescues(later())).toEqual([]);
  });

  test("held by another window a moment ago: left to it; held long ago: taken up", async () => {
    const id = await tab(["牛乳"]);
    await write(id, ["オフラインで書いた"], false);
    await applyBatch(purgeOf(id, "merge") as never);
    const key = rescueKey(id);
    const kept = (await getMeta<RescueStash | null>(key, null))!;
    await setMeta(key, { ...kept, claim: { token: "other", at: Date.now() } });
    expect(await settleRescues(later())).toEqual([]);
    expect(await getMeta(key, null)).not.toBeNull();
    await setMeta(key, { ...kept, claim: { token: "other", at: Date.now() - 6 * 60_000 } });
    expect(await settleRescues(later())).toHaveLength(1);
    expect(await getMeta(key, null)).toBeNull();
  });

  test("stopped part way (a file could not be staged again): taken up again where it stopped, one tab, each file once", async () => {
    const id = await tab(["牛乳"]);
    const refs: string[] = [];
    for (const name of ["一.webp", "二.webp"]) {
      refs.push(
        await stageUpload({
          noteId: id,
          file: new File([], name, { type: "image/webp" }),
          prepared: {
            blob: new Blob([new Uint8Array(10)]),
            mime: "image/webp",
            width: 1,
            height: 1,
          },
        }),
      );
    }
    const doc = await acquireDoc(id);
    appendBlocks(
      doc,
      refs.map((url, at) => ({ kind: "image" as const, url, name: `${at}.webp` })),
    );
    await flushDoc(id);
    await releaseDoc(id);
    await applyBatch(purgeOf(id, "merge") as never);

    const table = db().pendingUploads;
    const put = table.put.bind(table);
    let calls = 0;
    const failing = vi.spyOn(table, "put").mockImplementation((...args) => {
      calls += 1;
      return calls === 2 ? (Promise.reject(new Error("disk full")) as never) : put(...args);
    });
    expect(await settleRescues(later())).toEqual([]);
    failing.mockRestore();

    const made = await settleRescues(later());
    expect(made).toHaveLength(1);
    expect(await otherTabs(id)).toHaveLength(1);
    const waiting = await db().pendingUploads.toArray();
    expect(waiting).toHaveLength(2);
    expect(waiting.every((item) => item.noteId === made[0])).toBe(true);
    expect([...(await withDetachedDoc(made[0]!, imageUrls))].sort()).toEqual(
      waiting.map((item) => refFor(item.attachmentId)).sort(),
    );
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("stopped as a file was being staged again: staged again under the same id, no copy left over", async () => {
    const id = await tab(["牛乳"]);
    const ref = await stageUpload({
      noteId: id,
      file: new File([], "写真.webp", { type: "image/webp" }),
      prepared: { blob: new Blob([new Uint8Array(10)]), mime: "image/webp", width: 1, height: 1 },
    });
    const doc = await acquireDoc(id);
    appendBlocks(doc, [{ kind: "image", url: ref, name: "写真.webp" }]);
    await flushDoc(id);
    await releaseDoc(id);
    await applyBatch(purgeOf(id, "merge") as never);

    // Its waiting file stored, its row not.
    const table = db().attachments;
    const failing = vi
      .spyOn(table, "put")
      .mockImplementationOnce(() => Promise.reject(new Error("disk full")) as never);
    expect(await settleRescues(later())).toEqual([]);
    failing.mockRestore();

    const [made] = await settleRescues(later());
    const waiting = await db().pendingUploads.toArray();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.noteId).toBe(made);
    expect(await withDetachedDoc(made!, imageUrls)).toEqual([refFor(waiting[0]!.attachmentId)]);
  });

  /** A tab with an image pasted here and not sent, and a line not sent, deleted so; its rescue stopped after the new tab was made. */
  async function stoppedPartWay(): Promise<{ id: string; made: string }> {
    const id = await tab(["牛乳"]);
    const ref = await stageUpload({
      noteId: id,
      file: new File([], "写真.webp", { type: "image/webp" }),
      prepared: { blob: new Blob([new Uint8Array(10)]), mime: "image/webp", width: 1, height: 1 },
    });
    const doc = await acquireDoc(id);
    appendParagraphs(doc, ["オフラインで書いた"]);
    appendBlocks(doc, [{ kind: "image", url: ref, name: "写真.webp" }]);
    await flushDoc(id);
    await releaseDoc(id);
    await applyBatch(purgeOf(id, "merge") as never);
    const table = db().pendingUploads;
    const failing = vi
      .spyOn(table, "put")
      .mockImplementation(() => Promise.reject(new Error("disk full")) as never);
    expect(await settleRescues(later())).toEqual([]);
    failing.mockRestore();
    const [made] = await otherTabs(id);
    return { id, made: made!.noteId };
  }

  test("stopped part way, the new tab written in meanwhile: what was kept is still put in it", async () => {
    const { id, made } = await stoppedPartWay();
    await write(made, ["メモ"], false);
    expect(await settleRescues(later())).toEqual([made]);
    const text = await withDetachedDoc(made, extractText);
    expect(text).toContain("メモ");
    expect(text).toContain("オフラインで書いた");
    expect(await withDetachedDoc(made, imageUrls)).toHaveLength(1);
    expect(await getMeta(rescueKey(id), null)).toBeNull();
  });

  test("stopped part way, its saved-to note locked since: made on, as that note's tab", async () => {
    const id = await tab(["口座"]);
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    const doc = await acquireDoc(id);
    writeSaved(doc, { noteId, text: "口座", folderId: null, images: [] });
    appendParagraphs(doc, ["書き足した"]);
    await flushDoc(id);
    await releaseDoc(id);
    await applyBatch(purgeOf(id, "merge") as never);
    const stash = (await getMeta<RescueStash | null>(rescueKey(id), null))!;
    // Stopped once its new tab's id was chosen.
    await setMeta(rescueKey(id), { ...stash, tabId: "quick-tab-made" });
    await db().notes.update(noteId, { locked: true });
    expect(await settleRescues(later())).toEqual(["quick-tab-made"]);
    expect(await withDetachedDoc("quick-tab-made", readSaved)).toMatchObject({ noteId });
  });
});

describe("the sync engine", () => {
  type Op = { opId: string; kind: string; noteId?: string };

  /** A server that has deleted these notes for good: what is written in them is refused. */
  async function startEngine(purged: readonly string[]) {
    const server = fakeConvex({
      "sync:push": (args) => ({
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: (args.ops as Op[]).map((op) =>
          op.kind === "update" && purged.includes(op.noteId!)
            ? { opId: op.opId, status: "rejected", reason: "purged" }
            : { opId: op.opId, status: "ok" },
        ),
      }),
    });
    const engine = new SyncEngine({
      ...server.client,
      watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => {} }),
    } as unknown as ConvexReactClient);
    engines.push(engine);
    await engine.start(ME);
    return engine;
  }

  test("refused for a tab deleted for good, keeps what was written until the deletion comes in, which says what becomes of it", async () => {
    const id = await tab(["牛乳"]);
    const note = await createNote({ folderId: null, title: "メモ" });
    await db().outbox.clear();
    await write(id, ["オフラインで書いた"], false);
    await write(note, ["本文"], false);
    const engine = await startEngine([id, note]);
    await vi.waitFor(async () => expect(await db().outbox.count()).toBe(0), WAIT);
    // The tab's kept; another note's go, as before.
    expect(
      await db()
        .updates.where("noteId")
        .equals(id)
        .filter((row) => row.pushed === 0)
        .count(),
    ).toBeGreaterThan(0);
    expect(await db().updates.where("noteId").equals(note).count()).toBe(0);

    await (engine as unknown as { receive: (batch: unknown) => Promise<void> }).receive(
      purgeOf(id, "merge"),
    );
    // Made once nothing has been written in it for a moment.
    await vi.waitFor(async () => {
      const made = await otherTabs(id);
      expect(made).toHaveLength(1);
      expect(await withDetachedDoc(made[0]!.noteId, extractText)).toContain("オフラインで書いた");
    }, WAIT);
  }, 20_000);

  test("a file of a tab deleted so, refused as it went up: sent again while the tab may yet be kept, let go of otherwise", async () => {
    const engine = await startEngine([]);
    const reject = (attachmentId: string) =>
      (
        engine as unknown as {
          handleRejection: (
            opId: string,
            kind: string,
            reason?: string,
            entityId?: string,
          ) => Promise<void>;
        }
      ).handleRejection("op", "attachment.commit", "unknownAttachment", attachmentId);
    const staged = async (noteId: string) => {
      const ref = await stageUpload({
        noteId,
        file: new File([], "写真.webp", { type: "image/webp" }),
        prepared: { blob: new Blob([new Uint8Array(10)]), mime: "image/webp", width: 1, height: 1 },
      });
      const attachmentId = ref.slice(ref.lastIndexOf("/") + 1);
      await db().pendingUploads.update(attachmentId, { reserved: true, storageId: "s" } as never);
      return attachmentId;
    };

    // Its deletion not taken in here yet.
    const tabFile = await staged(await tab(["牛乳"]));
    await reject(tabFile);
    expect(await db().pendingUploads.get(tabFile)).toMatchObject({ reserved: false });

    // Another note's: let go of, as before.
    const noteFile = await staged(await createNote({ folderId: null, title: "メモ" }));
    await reject(noteFile);
    expect(await db().pendingUploads.get(noteFile)).toBeUndefined();
  });
});
