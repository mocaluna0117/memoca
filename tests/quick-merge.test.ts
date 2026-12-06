import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import {
  appendBlocks,
  appendParagraphs,
  imageUrls,
  quickImageRef,
  quickKey,
} from "@/lib/quick/body";
import { loadTabs, openTab } from "@/lib/quick/draft";
import { WRITING_MS, cannotMerge, mergeTabs, undoMerge } from "@/lib/quick/merge";
import { makeTabNote, writeSaved } from "@/lib/quick/tabs";
import { TODO_TAB_ID } from "@/lib/quick/todo-id";
import { refFor } from "@/lib/media/ref";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { syncClock } from "@/lib/sync/clock";
import { createNote, setNoteTrashed } from "@/lib/sync/mutations";
import { bodyFragment, extractText } from "@/lib/sync/ydoc";
import { seedInbox } from "./helpers/seed";

const ME = "user-1";
const engine = () => null;

// What happens meanwhile, as the tabs are read (loadTabs is read after the
// tabs are copied, before anything is written), and what the tab shown held
// as each tab was put back.
const h = vi.hoisted(() => ({
  meanwhile: null as null | (() => Promise<void>),
  restoring: [] as string[],
  shownAs: null as null | (() => Promise<string[]>),
}));
vi.mock("@/lib/quick/draft", async (original) => {
  const real = await original<typeof import("@/lib/quick/draft")>();
  return {
    ...real,
    loadTabs: async (userKey: string) => {
      const run = h.meanwhile;
      h.meanwhile = null;
      if (run) await run();
      return real.loadTabs(userKey);
    },
    restoreTab: async (userKey: string, tabId: string, at: number) => {
      if (h.shownAs) h.restoring.push((await h.shownAs()).join("|"));
      return real.restoreTab(userKey, tabId, at);
    },
  };
});

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.userKey, ME);
  await seedInbox();
});

afterEach(() => {
  vi.restoreAllMocks();
  ahead = 0;
  h.meanwhile = null;
  h.restoring = [];
  h.shownAs = null;
});

/** A while later: the tabs were last written in long enough ago (WRITING_MS). */
let ahead = 0;
function later() {
  ahead += WRITING_MS + 1_000;
  vi.restoreAllMocks();
  const real = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
}

/** An image of a tab's own, sent up: its block, and its file's row. */
const image = (tabId: string, name: string) => {
  const attachmentId = `att-${tabId.slice(-6)}-${name}`;
  return { attachmentId, part: { kind: "image" as const, url: refFor(attachmentId), name } };
};

/** A tab of this device's, open, with these lines (and images) in it, as an editor leaves it: a blank line at its end. */
async function tab(lines: string[], images: string[] = [], id?: string): Promise<string> {
  const tabId = id ?? (await openTab(ME))!;
  await makeTabNote(tabId);
  const doc = await acquireDoc(tabId);
  try {
    if (lines.length > 0) appendParagraphs(doc, lines);
    for (const name of images) {
      const { attachmentId, part } = image(tabId, name);
      appendBlocks(doc, [part]);
      await db().attachments.put({
        attachmentId,
        noteId: tabId,
        status: "committed",
        bytes: 10,
        mime: "image/webp",
        name,
        locked: false,
        width: 1,
        height: 1,
        deletedAt: null,
        seq: 1,
      });
    }
    appendParagraphs(doc, [""]);
    await flushDoc(tabId);
  } finally {
    await releaseDoc(tabId);
  }
  return tabId;
}

/** A body as its top-level blocks read: a line's text, or an image's url. */
const blocks = (noteId: string) =>
  withDetachedDoc(noteId, (doc) => {
    const group = bodyFragment(doc).get(0) as Y.XmlElement;
    return group.toArray().map((container) => {
      const content = (container as Y.XmlElement).get(0) as Y.XmlElement;
      return content.nodeName === "image"
        ? `[${String(content.getAttribute("url")).split("/").at(-1)}]`
        : content
            .toArray()
            .map((text) => text.toString())
            .join("");
    });
  });

const keyOf = (noteId: string) => withDetachedDoc(noteId, quickKey);
const trashed = async (noteId: string) => (await db().notes.get(noteId))?.deletedAt !== null;

describe("quick note tabs put together", () => {
  test("into the one shown, at its end, in the tabs' order, a blank line between; the others closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳", "卵"]);
    const second = await tab([], ["レシート"]);
    const third = await tab(["あとで"]);
    later();

    const result = await mergeTabs(ME, into, [first, second], engine);
    expect(result.kind).toBe("merged");
    expect(await blocks(into)).toEqual([
      "買うもの",
      "",
      "牛乳",
      "卵",
      "",
      `[att-${second.slice(-6)}-レシート]`,
      // The editor's own blank line, still at the end.
      "",
    ]);
    // The images are the tab's files still, which the server keeps while a note shows them.
    expect(await withDetachedDoc(into, imageUrls)).toEqual([
      refFor(`att-${second.slice(-6)}-レシート`),
    ]);
    // Closed, here and (through the trash) everywhere; the one shown stays shown.
    expect(await trashed(first)).toBe(true);
    expect(await trashed(second)).toBe(true);
    expect(await trashed(third)).toBe(false);
    const tabs = await loadTabs(ME);
    expect(tabs.ids).toEqual([into, third]);
    expect(tabs.active).toBe(into);
  });

  test("into the tab the editor has open: shown there as it is written", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const other = await tab(["牛乳"]);
    later();
    const open = await acquireDoc(into);
    try {
      await mergeTabs(ME, into, [other], engine);
      expect(extractText(open)).toBe("買うもの\n牛乳");
    } finally {
      await releaseDoc(into);
    }
  });

  test("a tab opened on another device (not among this one's) is put in, closed, and put back by 元に戻す", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const elsewhere = `${(await openTab(ME))!}`;
    // Not this device's own: taken out of its tabs, its note left as another device's.
    const kept = await loadTabs(ME);
    await setMeta(`${META.quickTabs}:${ME}`, {
      ...kept,
      ids: kept.ids.filter((id) => id !== elsewhere),
      active: into,
    });
    await tab(["よそで書いた"], [], elsewhere);
    await setMeta(`${META.quickTabs}:${ME}`, {
      ...kept,
      ids: kept.ids.filter((id) => id !== elsewhere),
      active: into,
    });
    later();
    const result = await mergeTabs(ME, into, [elsewhere], engine);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(await blocks(into)).toEqual(["買うもの", "", "よそで書いた", ""]);
    expect(await trashed(elsewhere)).toBe(true);
    await undoMerge(ME, result.merged);
    expect(await trashed(elsewhere)).toBe(false);
    expect(await blocks(into)).toEqual(["買うもの", ""]);
    // Shown again as the other device's: not made this one's.
    expect((await loadTabs(ME)).ids).not.toContain(elsewhere);
  });

  test("into an empty one: from its first line, no blank line before", async () => {
    const into = (await loadTabs(ME)).active;
    await tab([], [], into);
    const other = await tab(["メモ"]);
    later();
    await mergeTabs(ME, into, [other], engine);
    expect(await blocks(into)).toEqual(["メモ", ""]);
  });

  test("an empty tab chosen is closed, adding nothing", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const empty = await tab([]);
    later();
    const before = await blocks(into);
    const result = await mergeTabs(ME, into, [empty], engine);
    expect(result.kind).toBe("merged");
    expect(await blocks(into)).toEqual(before);
    expect(await trashed(empty)).toBe(true);
  });

  test("元に戻す: what was added taken out, the tabs back where they were, the one shown still shown", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    const before = await keyOf(into);
    const result = await mergeTabs(ME, into, [first, second], engine);
    if (result.kind !== "merged") throw new Error(result.kind);

    await undoMerge(ME, result.merged);
    expect(await blocks(into)).toEqual(["買うもの", ""]);
    expect(await keyOf(into)).not.toBe("");
    expect(await trashed(first)).toBe(false);
    expect(await trashed(second)).toBe(false);
    const tabs = await loadTabs(ME);
    expect(tabs.ids).toEqual([into, first, second]);
    expect(tabs.active).toBe(into);
    // Only what was added went: the tab's own blocks are as they were, ids and all.
    expect((await keyOf(into)).length).toBe(before.length);
  });

  test("元に戻す puts the tabs back before it takes anything out: stopped between, in both, never in neither", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    later();
    const result = await mergeTabs(ME, into, [first], engine);
    if (result.kind !== "merged") throw new Error(result.kind);
    h.shownAs = () => blocks(into);
    await undoMerge(ME, result.merged);
    expect(h.restoring).toEqual(["買うもの||牛乳|"]);
    expect(await blocks(into)).toEqual(["買うもの", ""]);
  });

  test("元に戻す finds what was added where it was moved to: indented under a block of the tab's own", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    later();
    const result = await mergeTabs(ME, into, [first], engine);
    if (result.kind !== "merged") throw new Error(result.kind);
    // As the editor indents: the block moved into a group under the one before it.
    const doc = await acquireDoc(into);
    doc.transact(() => {
      const group = bodyFragment(doc).get(0) as Y.XmlElement;
      const milk = group
        .toArray()
        .findIndex((node) => (node as Y.XmlElement).toString().includes("牛乳"));
      const moved = (group.get(milk) as Y.XmlElement).clone();
      group.delete(milk, 1);
      const under = new Y.XmlElement("blockGroup");
      (group.get(0) as Y.XmlElement).insert(1, [under]);
      under.insert(0, [moved]);
    });
    await flushDoc(into);
    await releaseDoc(into);
    expect(await withDetachedDoc(into, extractText)).toContain("牛乳");

    await undoMerge(ME, result.merged);
    expect(await withDetachedDoc(into, extractText)).toBe("買うもの");
    // No group left empty under the tab's own block.
    expect(
      await withDetachedDoc(
        into,
        (d) => ((bodyFragment(d).get(0) as Y.XmlElement).get(0) as Y.XmlElement).length,
      ),
    ).toBe(1);
  });

  test("a tab changed after it was copied (another window, another device) is left open, all of it its own; the rest closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    h.meanwhile = async () => {
      const doc = await acquireDoc(second);
      appendParagraphs(doc, ["あとから"]);
      await flushDoc(second);
      await releaseDoc(second);
    };
    const result = await mergeTabs(ME, into, [first, second], engine);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(result.kept).toEqual([second]);
    expect(result.merged.tabs.map((each) => each.id)).toEqual([first]);
    expect(await trashed(first)).toBe(true);
    expect(await trashed(second)).toBe(false);
    expect(await withDetachedDoc(second, extractText)).toContain("あとから");
  });
});

describe("what is not put together", () => {
  test("a tab saved to a note (not locked): what it holds is that note's", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const saved = await tab(["保存した"]);
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    const doc = await acquireDoc(saved);
    writeSaved(doc, {
      noteId,
      text: extractText(doc),
      key: quickKey(doc),
      folderId: null,
      images: [],
    });
    await flushDoc(saved);
    await releaseDoc(saved);
    later();
    expect(await cannotMerge(saved)).toBe("saved");
    expect(await mergeTabs(ME, into, [saved], engine)).toMatchObject({
      kind: "refused",
      why: "saved",
    });
    expect(await trashed(saved)).toBe(false);
  });

  test("a tab whose body would not come across whole (two block groups at its top)", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const odd = await tab(["一つ目の組"]);
    const doc = await acquireDoc(odd);
    doc.transact(() => {
      const second = new Y.XmlElement("blockGroup");
      const container = new Y.XmlElement("blockContainer");
      container.setAttribute("id", "second");
      const para = new Y.XmlElement("paragraph");
      para.insert(0, [new Y.XmlText("二つ目の組")]);
      container.insert(0, [para]);
      second.insert(0, [container]);
      bodyFragment(doc).insert(1, [second]);
    });
    await flushDoc(odd);
    await releaseDoc(odd);
    later();
    expect(await cannotMerge(odd)).toBe("unreadable");
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [odd], engine)).toMatchObject({
      kind: "refused",
      why: "unreadable",
    });
    expect(await keyOf(into)).toBe(before);
    expect(await trashed(odd)).toBe(false);
  });

  test("images only, into a tab with nothing in it (it would look empty on the other devices); into one with an image of its own, put", async () => {
    const into = (await loadTabs(ME)).active;
    await tab([], [], into);
    const photo = await tab([], ["写真"]);
    later();
    expect(await mergeTabs(ME, into, [photo], engine)).toEqual({
      kind: "intoRefused",
      why: "empty",
    });
    expect(await trashed(photo)).toBe(false);
    expect(await blocks(into)).toEqual([""]);

    const other = await tab([], ["領収書"]);
    later();
    expect((await mergeTabs(ME, other, [photo], engine)).kind).toBe("merged");
  });

  test("into a tab closed meanwhile (on another device): nothing written, nothing closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    h.meanwhile = () => setNoteTrashed(into, true);
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [other], engine)).toEqual({
      kind: "intoRefused",
      why: "gone",
    });
    expect(await keyOf(into)).toBe(before);
    expect(await trashed(other)).toBe(false);
  });

  test("written in a moment ago by the server's clock, this device's slow: as long ago as it was", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    // This device a minute behind the server; the tab stamped 30 s ago, by the server's clock.
    syncClock(Date.now() + 60_000);
    try {
      await db().notes.update(other, { updatedAt: Date.now() + 60_000 - 30_000 });
      await db().bodies.update(other, { updatedAt: Date.now() - 30_000 });
      expect(await cannotMerge(other)).toBeNull();
    } finally {
      syncClock(Date.now());
    }
  });
});

describe("a tab not ready stops it all: nothing written, nothing closed", () => {
  /** The one shown and a ready tab, then `other`, chosen after it. */
  async function setUp(other: () => Promise<string>) {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const ready = await tab(["牛乳"]);
    const notReady = await other();
    return { into, ready, notReady };
  }

  async function nothingDone(into: string, ids: string[], before: string) {
    expect(await keyOf(into)).toBe(before);
    for (const id of ids) expect(await trashed(id)).toBe(false);
    expect((await loadTabs(ME)).ids).toEqual(expect.arrayContaining(ids));
  }

  test("written in a moment ago (perhaps in another window, or on another device)", async () => {
    const { into, ready, notReady } = await setUp(() => tab(["卵"]));
    later();
    // Written in again, just now.
    const now = Date.now();
    await db().notes.update(notReady, { updatedAt: now - 2_000 });
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [ready, notReady], engine)).toEqual({
      kind: "refused",
      tabId: notReady,
      why: "writing",
    });
    await nothingDone(into, [ready, notReady], before);
  });

  test("not all of it here yet", async () => {
    const { into, ready, notReady } = await setUp(() => tab(["卵"]));
    await db().notes.update(notReady, { lastUpdateSeq: 5 });
    later();
    const before = await keyOf(into);
    const result = await mergeTabs(ME, into, [ready, notReady], engine);
    expect(result).toMatchObject({ kind: "refused", tabId: notReady, why: "incomplete" });
    await nothingDone(into, [ready, notReady], before);
  });

  test("an image still going up, or not in place", async () => {
    const { into, ready, notReady } = await setUp(() => tab(["写真"], ["空"]));
    later();
    const before = await keyOf(into);

    await db().pendingUploads.put({
      attachmentId: "going",
      noteId: notReady,
      blob: new Blob(),
    } as never);
    expect(await mergeTabs(ME, into, [ready, notReady], engine)).toMatchObject({
      kind: "refused",
      why: "uploading",
    });
    await db().pendingUploads.clear();

    const doc = await acquireDoc(notReady);
    appendBlocks(doc, [{ kind: "image", url: quickImageRef("draft"), name: "下書き" }]);
    await flushDoc(notReady);
    await releaseDoc(notReady);
    later();
    expect(await cannotMerge(notReady)).toBe("uploading");
    expect(await mergeTabs(ME, into, [ready, notReady], engine)).toMatchObject({
      kind: "refused",
      why: "uploading",
    });
    await nothingDone(into, [ready, notReady], before);
  });

  test("saved to a note that is locked now", async () => {
    const { into, ready, notReady } = await setUp(() => tab(["口座"]));
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    await db().notes.update(noteId, { locked: true });
    const doc = await acquireDoc(notReady);
    writeSaved(doc, {
      noteId,
      text: extractText(doc),
      key: quickKey(doc),
      folderId: null,
      images: [],
    });
    await flushDoc(notReady);
    await releaseDoc(notReady);
    later();
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [ready, notReady], engine)).toMatchObject({
      kind: "refused",
      why: "locked",
    });
    await nothingDone(into, [ready, notReady], before);
  });

  test("into the Todo, or into a tab saved to a note locked now: refused", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    expect(await mergeTabs(ME, TODO_TAB_ID, [other], engine)).toEqual({
      kind: "intoRefused",
      why: "todo",
    });

    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    await db().notes.update(noteId, { locked: true });
    const doc = await acquireDoc(into);
    writeSaved(doc, {
      noteId,
      text: extractText(doc),
      key: quickKey(doc),
      folderId: null,
      images: [],
    });
    await flushDoc(into);
    await releaseDoc(into);
    later();
    expect(await mergeTabs(ME, into, [other], engine)).toEqual({
      kind: "intoRefused",
      why: "locked",
    });
    expect(await trashed(other)).toBe(false);
  });
});
