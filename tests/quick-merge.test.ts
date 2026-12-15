import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
import {
  appendBlocks,
  appendParagraphs,
  imageUrls,
  quickImageRef,
  quickKey,
} from "@/lib/quick/body";
import { loadTabs, openTab } from "@/lib/quick/draft";
import {
  type MergeResult,
  WRITING_MS,
  cannotMerge,
  OWN_PURGE_MS,
  mergeTabs as merge,
  settleMergePurges,
} from "@/lib/quick/merge";
import { contentOf } from "@/lib/quick/closed";
import { ownPurges } from "@/lib/quick/rescue-stash";
import { makeTabNote, writeSaved, writeTabTitle } from "@/lib/quick/tabs";
import { TODO_TAB_ID } from "@/lib/quick/todo-id";
import { refFor } from "@/lib/media/ref";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { syncClock } from "@/lib/sync/clock";
import { createNote, setNoteTrashed } from "@/lib/sync/mutations";
import { bodyFragment, extractText } from "@/lib/sync/ydoc";
import type { SyncEngine } from "@/lib/sync/engine";
import { fakeConvex } from "./helpers/fake-convex";
import { seedInbox } from "./helpers/seed";

const ME = "user-1";

/** The sync engine, as running: online, unless a test says otherwise. */
const status = { state: "idle" as string };
const engine = () => ({ current: status, ensureBody: async () => {} }) as unknown as SyncEngine;

/**
 * The server: what this device stores is taken, and comes back from it
 * (pushed), a moment later, while it is up (`h.serverUp`). Asked to delete
 * tabs for good, it answers as `h.purge` says (all deleted, by default).
 */
type PurgeArgs = {
  noteIds: string[];
  trashedAt: Record<string, { t: number; d: string }>;
  seen: Record<string, { through: number; deviceId: string }>;
};
const server = fakeConvex({
  "trash:purge": (args) => h.purge(args as PurgeArgs),
});
const purges = () => server.callsTo("trash:purge").map((call) => call.args as PurgeArgs);
const mergeTabs = (
  userKey: string,
  into: string,
  from: string[],
  sync: () => SyncEngine | null = engine,
): Promise<MergeResult> => merge(userKey, into, from, sync, server.client);
let acking: ReturnType<typeof setInterval> | undefined;

// What happens meanwhile, as the tabs are read (loadTabs is read after the
// tabs are copied, before anything is written), and what the tab shown held
// as each tab was put back.
const h = vi.hoisted(() => ({
  meanwhile: null as null | (() => Promise<void>),
  serverUp: true,
  racing: false,
  purge: (args: { noteIds: string[] }): unknown => ({
    freed: 0,
    complete: true,
    kept: [] as string[],
    left: [] as string[],
    _: args,
  }),
  closeFails: new Map<string, "before" | "after">(),
  /** Run once a tab is closed (another window writing in it, say). */
  afterClose: null as null | ((tabId: string) => Promise<void>),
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
    closeTab: async (userKey: string, tabId: string) => {
      const fails = h.closeFails.get(tabId);
      if (fails === "before") throw new Error("closing failed");
      const tabs = await real.closeTab(userKey, tabId);
      if (fails === "after") throw new Error("closing failed");
      const run = h.afterClose;
      h.afterClose = null;
      if (run) await run(tabId);
      return tabs;
    },
  };
});

const DEFAULT_PURGE = h.purge;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.userKey, ME);
  await seedInbox();
  acking = setInterval(() => {
    if (!h.serverUp) return;
    void (async () => {
      const sent = await db().updates.where("pushed").equals(0).toArray();
      // As the pull brings them back (sync/apply): each put again, marked.
      await db().updates.bulkPut(
        sent.map((row) => ({ ...row, data: new Uint8Array(row.data), pushed: 1 as const })),
      );
    })().catch(() => undefined);
  }, 20);
});

afterEach(() => {
  clearInterval(acking);
  vi.restoreAllMocks();
  ahead = 0;
  h.meanwhile = null;
  h.afterClose = null;
  h.serverUp = true;
  h.racing = false;
  h.purge = DEFAULT_PURGE;
  h.closeFails.clear();
  status.state = "idle";
  server.calls.length = 0;
});

/** A while later: the tabs were last written in long enough ago (WRITING_MS). */
let ahead = 0;
function later() {
  ahead += WRITING_MS + 1_000;
  vi.restoreAllMocks();
  const real = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => real() + (h.racing ? (ahead += 5_000) : ahead));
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

    const result = await mergeTabs(ME, into, [first, second]);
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
    // Then deleted for good, the server told how far this device had each,
    // and kept here as asked until that comes back.
    const device = await deviceId();
    expect(purges()).toHaveLength(1);
    const [asked] = purges();
    expect(asked!.noteIds).toEqual([first, second]);
    for (const id of [first, second]) {
      expect(asked!.trashedAt[id]).toEqual((await db().notes.get(id))!.ts.trash);
      expect(asked!.seen[id]).toEqual({ through: 0, deviceId: device });
    }
    expect(Object.keys(await ownPurges()).sort()).toEqual([first, second].sort());
    // With what each held as it was copied: written in after, it is kept as the deletion comes back.
    const own = await ownPurges();
    for (const id of [first, second]) {
      expect(own[id]!.content).toEqual(await withDetachedDoc(id, contentOf));
    }
  });

  test("written in elsewhere past what was copied, or out of the trash: not deleted, and put back where it was", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    const third = await tab(["あとで"]);
    later();
    h.purge = () => ({ freed: 0, complete: true, kept: [second], left: [] });
    const result = await mergeTabs(ME, into, [first, second]);
    expect(result).toEqual({ kind: "merged", into, closed: [first], kept: [second] });
    expect(await trashed(first)).toBe(true);
    expect(await trashed(second)).toBe(false);
    const tabs = await loadTabs(ME);
    expect(tabs.ids).toEqual([into, second, third]);
    expect(tabs.active).toBe(into);
    expect(Object.keys(await ownPurges())).toEqual([first]);
  });

  test("the deletion not reaching the server: closed, and asked again by the repair pass", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    h.purge = () => {
      throw new Error("offline");
    };
    const result = await mergeTabs(ME, into, [first, second]);
    expect(result).toEqual({ kind: "merged", into, closed: [first, second], kept: [] });
    expect(await trashed(first)).toBe(true);
    expect(Object.keys(await ownPurges()).sort()).toEqual([first, second].sort());

    // Meanwhile one was written in elsewhere and opened again (lib/quick/closed).
    await setNoteTrashed(second, false);
    h.purge = DEFAULT_PURGE;
    server.calls.length = 0;
    await settleMergePurges(server.client);
    expect(purges().map((args) => args.noteIds)).toEqual([[first]]);
    expect(Object.keys(await ownPurges())).toEqual([first]);

    // The server keeping it (written in elsewhere): out of the trash.
    h.purge = () => ({ freed: 0, complete: true, kept: [first], left: [] });
    await settleMergePurges(server.client);
    expect(await trashed(first)).toBe(false);
    expect(await ownPurges()).toEqual({});
  });

  test("asked again for long, its deletion never seen: let go of", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    later();
    // Neither deleted nor kept (the server does not have it): asked again each pass.
    h.purge = () => ({ freed: 0, complete: true, kept: [], left: [] });
    await mergeTabs(ME, into, [first]);
    await settleMergePurges(server.client);
    expect(Object.keys(await ownPurges())).toEqual([first]);
    server.calls.length = 0;
    ahead += OWN_PURGE_MS;
    later();
    await settleMergePurges(server.client);
    expect(purges()).toHaveLength(0);
    expect(await ownPurges()).toEqual({});
  });

  test("more than one round's worth: asked again for what is left while it gets anywhere", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    let rounds = 0;
    h.purge = (args) => {
      rounds += 1;
      return {
        freed: 1,
        complete: false,
        kept: [],
        left: rounds === 1 ? args.noteIds.slice(1) : [],
      };
    };
    await mergeTabs(ME, into, [first, second]);
    expect(purges().map((args) => args.noteIds)).toEqual([[first, second], [second]]);
    // None reached: not asked again at once.
    server.calls.length = 0;
    h.purge = (args) => ({ freed: 0, complete: false, kept: [], left: args.noteIds });
    const third = await tab(["あとで"]);
    later();
    await mergeTabs(ME, into, [third]);
    expect(purges()).toHaveLength(1);
  });

  test("into the tab the editor has open: shown there as it is written", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const other = await tab(["牛乳"]);
    later();
    const open = await acquireDoc(into);
    try {
      await mergeTabs(ME, into, [other]);
      expect(extractText(open)).toBe("買うもの\n牛乳");
    } finally {
      await releaseDoc(into);
    }
  });

  test("a tab opened on another device (not among this one's) is put in, and deleted for good", async () => {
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
    const result = await mergeTabs(ME, into, [elsewhere]);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(await blocks(into)).toEqual(["買うもの", "", "よそで書いた", ""]);
    expect(await trashed(elsewhere)).toBe(true);
    expect(purges()[0]!.noteIds).toEqual([elsewhere]);
  });

  test("into an empty one: from its first line, no blank line before", async () => {
    const into = (await loadTabs(ME)).active;
    await tab([], [], into);
    const other = await tab(["メモ"]);
    later();
    await mergeTabs(ME, into, [other]);
    expect(await blocks(into)).toEqual(["メモ", ""]);
  });

  test("a tab's title goes in as the first line of what it adds, a title alone too; the one written into keeps its own", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    await writeTabTitle(into, "買い物");
    const titled = await tab(["牛乳"]);
    await writeTabTitle(titled, "週末");
    const named = await tab([]);
    await writeTabTitle(named, "あとで調べる");
    later();
    const result = await mergeTabs(ME, into, [titled, named]);
    expect(result.kind).toBe("merged");
    expect(await blocks(into)).toEqual(["買うもの", "", "週末", "牛乳", "", "あとで調べる", ""]);
    expect((await db().notes.get(into))?.title).toBe("買い物");
    expect(await trashed(titled)).toBe(true);
    expect(await trashed(named)).toBe(true);
  });

  test("a tab given another title after it was copied is left open, its title its own", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    await writeTabTitle(first, "週末");
    later();
    h.meanwhile = async () => {
      await writeTabTitle(first, "来週末");
    };
    const result = await mergeTabs(ME, into, [first]);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(result.kept).toEqual([first]);
    expect(await trashed(first)).toBe(false);
  });

  test("an empty tab chosen is closed, adding nothing", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const empty = await tab([]);
    later();
    const before = await blocks(into);
    const result = await mergeTabs(ME, into, [empty]);
    expect(result.kind).toBe("merged");
    expect(await blocks(into)).toEqual(before);
    expect(await trashed(empty)).toBe(true);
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
    const result = await mergeTabs(ME, into, [first, second]);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(result.kept).toEqual([second]);
    expect(result.closed).toEqual([first]);
    expect(await trashed(first)).toBe(true);
    expect(await trashed(second)).toBe(false);
    expect(await withDetachedDoc(second, extractText)).toContain("あとから");
    expect(purges()[0]!.noteIds).toEqual([first]);
  });

  test("a tab only taken out of since it was copied (a line deleted in another window) is left open too", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳", "卵"]);
    later();
    h.meanwhile = async () => {
      const doc = await acquireDoc(first);
      const group = bodyFragment(doc).get(0) as Y.XmlElement;
      group.delete(1, 1);
      await flushDoc(first);
      await releaseDoc(first);
    };
    const result = await mergeTabs(ME, into, [first]);
    expect(result).toEqual({ kind: "merged", into, closed: [], kept: [first] });
    expect(await trashed(first)).toBe(false);
    expect(purges()).toHaveLength(0);
  });

  test("a tab written in once closed, before its deletion is asked (another window of this device): not deleted, put back", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    // As the second is closed, another window writes in the first, closed already.
    h.afterClose = async (closed) => {
      if (closed !== first) return;
      h.afterClose = async (other) => {
        if (other !== second) return;
        const doc = await acquireDoc(first);
        appendParagraphs(doc, ["別の窓で書いた"]);
        await flushDoc(first);
        await releaseDoc(first);
      };
    };
    const result = await mergeTabs(ME, into, [first, second]);
    if (result.kind !== "merged") throw new Error(result.kind);
    expect(result.kept).toEqual([first]);
    expect(result.closed).toEqual([second]);
    expect(purges()[0]!.noteIds).toEqual([second]);
    expect(await trashed(first)).toBe(false);
    expect(await withDetachedDoc(first, extractText)).toContain("別の窓で書いた");
  });

  test("a tab that could not be closed is left, and not deleted; one closed though it said otherwise is", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["買うもの"], [], into);
    const first = await tab(["牛乳"]);
    const second = await tab(["卵"]);
    later();
    h.closeFails.set(first, "before");
    h.closeFails.set(second, "after");
    const result = await mergeTabs(ME, into, [first, second]);
    expect(result).toEqual({ kind: "merged", into, closed: [second], kept: [first] });
    expect(await trashed(first)).toBe(false);
    expect(purges()[0]!.noteIds).toEqual([second]);
  });
});

describe("nothing done, the tabs ready", () => {
  test("offline: not asked of the server at all", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [other], () => null)).toEqual({
      kind: "failed",
      why: "offline",
    });
    status.state = "offline";
    expect(await mergeTabs(ME, into, [other])).toEqual({ kind: "failed", why: "offline" });
    status.state = "idle";
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(await mergeTabs(ME, into, [other])).toEqual({ kind: "failed", why: "offline" });
    expect(await keyOf(into)).toBe(before);
    expect(await trashed(other)).toBe(false);
    expect(purges()).toHaveLength(0);
  });

  test("too large to send as one change: refused before anything is written", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const big = await tab(["あ".repeat(400_000)]);
    later();
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [big])).toEqual({ kind: "failed", why: "tooLarge" });
    expect(await keyOf(into)).toBe(before);
    expect(await trashed(big)).toBe(false);
  });

  test("what is added not back from the server in time: taken out again, nothing closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    h.serverUp = false;
    const before = await blocks(into);
    // Time running on fast, past the wait.
    h.racing = true;
    expect(await mergeTabs(ME, into, [other])).toEqual({ kind: "failed", why: "notStored" });
    expect(await blocks(into)).toEqual(before);
    expect(await trashed(other)).toBe(false);
    expect((await loadTabs(ME)).ids).toContain(other);
    expect(purges()).toHaveLength(0);
  });

  test("what is added refused by the server (gone before it came back): taken out again, nothing closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    h.serverUp = false;
    // Refused as it is sent: its stored part let go of (sync/engine handleRejection).
    const refusing = setInterval(() => {
      void db()
        .updates.where("noteId")
        .equals(into)
        .filter((row) => row.pushed === 0)
        .delete()
        .catch(() => undefined);
    }, 20);
    try {
      expect(await mergeTabs(ME, into, [other])).toEqual({ kind: "failed", why: "notStored" });
    } finally {
      clearInterval(refusing);
    }
    expect(await trashed(other)).toBe(false);
    expect(purges()).toHaveLength(0);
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
    expect(await mergeTabs(ME, into, [saved])).toMatchObject({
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
    expect(await mergeTabs(ME, into, [odd])).toMatchObject({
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
    expect(await mergeTabs(ME, into, [photo])).toEqual({
      kind: "intoRefused",
      why: "empty",
    });
    expect(await trashed(photo)).toBe(false);
    expect(await blocks(into)).toEqual([""]);

    const other = await tab([], ["領収書"]);
    later();
    expect((await mergeTabs(ME, other, [photo])).kind).toBe("merged");
  });

  test("into a tab closed meanwhile (on another device): nothing written, nothing closed", async () => {
    const into = (await loadTabs(ME)).active;
    await tab(["本文"], [], into);
    const other = await tab(["メモ"]);
    later();
    h.meanwhile = () => setNoteTrashed(into, true);
    const before = await keyOf(into);
    expect(await mergeTabs(ME, into, [other])).toEqual({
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
    expect(await mergeTabs(ME, into, [ready, notReady])).toEqual({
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
    const result = await mergeTabs(ME, into, [ready, notReady]);
    expect(result).toMatchObject({ kind: "refused", tabId: notReady, why: "incomplete" });
    await nothingDone(into, [ready, notReady], before);
  });

  test("an image another device added and has not sent up yet (no row of it here, or not committed)", async () => {
    const { into, ready, notReady } = await setUp(() => tab(["写真"], ["空"]));
    const { attachmentId } = image(notReady, "空");
    later();
    const before = await keyOf(into);
    await db().attachments.delete(attachmentId);
    expect(await cannotMerge(notReady)).toBe("imageMissing");
    await db().attachments.put({
      attachmentId,
      noteId: "another-device-note",
      status: "reserved",
      bytes: 10,
      mime: "image/webp",
      name: "空",
      locked: false,
      width: 1,
      height: 1,
      deletedAt: null,
      seq: 1,
    });
    expect(await cannotMerge(notReady)).toBe("uploading");
    expect(await mergeTabs(ME, into, [ready, notReady])).toMatchObject({
      kind: "refused",
      why: "uploading",
    });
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
    expect(await mergeTabs(ME, into, [ready, notReady])).toMatchObject({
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
    expect(await mergeTabs(ME, into, [ready, notReady])).toMatchObject({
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
    expect(await mergeTabs(ME, into, [ready, notReady])).toMatchObject({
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
    expect(await mergeTabs(ME, TODO_TAB_ID, [other])).toEqual({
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
    expect(await mergeTabs(ME, into, [other])).toEqual({
      kind: "intoRefused",
      why: "locked",
    });
    expect(await trashed(other)).toBe(false);
  });
});
