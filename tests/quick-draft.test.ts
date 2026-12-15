import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { DRAFT_DELAY_MS, clearDraft, keepDraft, loadDraft, unsaved } from "@/lib/quick/draft";

/** The tab these drafts are of, and where its draft is kept. */
const TAB = "tab-1";
const KEY = `${META.quickDraft}:${TAB}`;

const ME = "user-me";

/** Lets Dexie's writes land, fake timers or not. */
const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const textOf = async (userKey = ME) => (await loadDraft(userKey, TAB))?.text ?? null;

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

let keeper: ReturnType<typeof keepDraft>;

beforeEach(async () => {
  await resetLocalData();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  keeper = keepDraft(ME, TAB);
  keeper.release();
});

afterEach(async () => {
  vi.restoreAllMocks();
  keeper.dispose();
  setVisibility("visible");
  await settle();
  vi.useRealTimers();
  await clearDraft(ME, TAB);
});

describe("the quick note's draft", () => {
  test("gives its images back as copies, not as the files read from the device", async () => {
    // What a row's blob is in WebKit: a handle on the stored file, which a
    // write of the row with it, after a restart, loses.
    const stored = {
      size: 3,
      type: "image/webp",
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as unknown as Blob;
    // As the row comes back from the device (a blob is not cloned into fake-indexeddb).
    vi.spyOn(db().meta, "get").mockResolvedValueOnce({
      key: KEY,
      value: {
        text: "写真",
        images: [{ key: "k1", name: "a.webp", blob: stored, mime: "image/webp", width: 1, height: 1 }],
        updatedAt: 0,
        userKey: ME,
      },
    });
    const draft = (await loadDraft(ME, TAB))!;
    const image = draft.images![0]!;
    expect(image.blob).not.toBe(stored);
    expect(image.blob).toBeInstanceOf(Blob);
    expect(new Uint8Array(await image.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("is written once typing pauses, not at every key", async () => {
    keeper.update("買");
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS - 50);
    keeper.update("買い物");
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS - 50);
    await settle();
    expect(await textOf()).toBeNull();

    await vi.advanceTimersByTimeAsync(50);
    await settle();
    expect(await textOf()).toBe("買い物");
  });

  test("is not written before the one already there has been read", async () => {
    await setMeta(KEY, { text: "前の", updatedAt: 0, userKey: ME });
    const reading = keepDraft(ME, TAB);
    try {
      reading.update("新しい");
      await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS * 2);
      setVisibility("hidden");
      window.dispatchEvent(new Event("pagehide"));
      await reading.flush(true);
      await settle();
      expect(await textOf()).toBe("前の");

      // Read and offered: now what the field holds is written, once typing pauses.
      setVisibility("visible");
      reading.release();
      await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS);
      await settle();
      expect(await textOf()).toBe("新しい");
    } finally {
      reading.dispose();
    }
  });

  test("is written at once when the page goes out of sight, or away", async () => {
    keeper.update("隠れる前");
    setVisibility("hidden");
    await settle();
    expect(await textOf()).toBe("隠れる前");

    setVisibility("visible");
    keeper.update("離れる前");
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(await textOf()).toBe("離れる前");
  });

  test("going out of sight writes what this window holds, over what another wrote meanwhile", async () => {
    keeper.update("この窓");
    await keeper.flush();
    await setMeta(KEY, { text: "別の窓", updatedAt: 0, userKey: ME });

    // Unchanged here since it was written: a pause does not write it again...
    await keeper.flush();
    expect(await textOf()).toBe("別の窓");
    // ...but the page going away might be the last this window runs.
    setVisibility("hidden");
    await settle();
    expect(await textOf()).toBe("この窓");
  });

  test("is forgotten when nothing is left in it", async () => {
    keeper.update("消す");
    await keeper.flush();
    keeper.update("  \n ");
    await keeper.flush();
    expect(await loadDraft(ME, TAB)).toBeNull();
  });

  test("once saved as a note, what was waiting is not written after all", async () => {
    keeper.update("保存した");
    keeper.cancel();
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS * 2);
    setVisibility("hidden");
    await settle();
    expect(await loadDraft(ME, TAB)).toBeNull();
  });

  test("a flush is done only once the draft is written: a window may close straight after", async () => {
    let written!: () => void;
    const put = vi
      .spyOn(db().meta, "put")
      .mockImplementation(
        () => new Promise((resolve) => (written = () => resolve(META.quickDraft))) as never,
      );
    keeper.update("閉じる前");
    let done = false;
    const flushed = keeper.flush().then(() => {
      done = true;
    });
    await settle();
    expect(put).toHaveBeenCalledOnce();
    expect(done).toBe(false);
    written();
    await flushed;
    expect(done).toBe(true);
  });

  test("what is waiting is written when the quick note goes away", async () => {
    keeper.update("閉じる前");
    keeper.dispose();
    await settle();
    expect(await textOf()).toBe("閉じる前");
    // A fresh one, for afterEach to put away.
    keeper = keepDraft(ME, TAB);
  });

  test("is forgotten only by the account that wrote it", async () => {
    await setMeta(KEY, { text: "前の人の下書き", updatedAt: 0, userKey: "user-other" });
    // An empty field here, and a save, say nothing about another account's draft.
    keeper.update("");
    await keeper.flush(true);
    await clearDraft(ME, TAB);
    expect(await textOf("user-other")).toBe("前の人の下書き");
    await clearDraft("user-other", TAB);
    expect(await textOf("user-other")).toBeNull();
  });

  test("is the account's that wrote it: another signed in on the device is not shown it", async () => {
    keeper.update("私の下書き");
    await keeper.flush();
    expect(await textOf("user-other")).toBeNull();
    expect(await textOf()).toBe("私の下書き");
    // One kept before drafts knew their account is no one's.
    await setMeta(KEY, { text: "古い下書き", updatedAt: 0 });
    expect(await textOf()).toBeNull();
  });
});

describe("unsaved", () => {
  const saved = (over: Partial<{ text: string; key: string; images: string[] }> = {}) => ({
    noteId: "note-1",
    text: "買い物\n牛乳",
    images: [],
    ...over,
  });

  test("by what its body says, where both have it: a line made a list is a change", () => {
    const was = saved({ key: "<p>買い物</p>" });
    expect(unsaved({ text: "買い物\n牛乳", key: "<p>買い物</p>", images: [], saved: was })).toBe(false);
    expect(unsaved({ text: "買い物\n牛乳", key: "<li>買い物</li>", images: [], saved: was })).toBe(true);
  });

  test("saved before the editor, with a blank line, is still saved once read back from a body", () => {
    // What a body reads back as leaves the blank line out.
    const was = saved({ text: "買い物\n\n牛乳" });
    expect(unsaved({ text: "買い物\n牛乳", key: "<p/>", images: [], saved: was })).toBe(false);
    expect(unsaved({ text: "買い物\n牛乳\n卵", key: "<p/>", images: [], saved: was })).toBe(true);
  });

  test("an image added or taken out is a change; nothing at all is nothing to save", () => {
    expect(unsaved({ text: "買い物\n牛乳", images: [{ key: "a" }], saved: saved() })).toBe(true);
    expect(unsaved({ text: "  ", images: [], saved: null })).toBe(false);
  });
  test("a title is something to save, alone too; one typed since it was saved is a change", () => {
    expect(unsaved({ text: "", images: [], title: "会議", saved: null })).toBe(true);
    expect(unsaved({ text: "", images: [], title: "  ", saved: null })).toBe(false);
    const was = { ...saved(), title: "会議" };
    expect(unsaved({ text: "買い物\n牛乳", images: [], title: "会議 ", saved: was })).toBe(false);
    expect(unsaved({ text: "買い物\n牛乳", images: [], title: "定例会議", saved: was })).toBe(true);
    expect(unsaved({ text: "買い物\n牛乳", images: [], title: "", saved: was })).toBe(true);
  });

  test("saved before a tab had a title, it is still saved with none", () => {
    expect(unsaved({ text: "買い物\n牛乳", images: [], title: "", saved: saved() })).toBe(false);
    expect(unsaved({ text: "買い物\n牛乳", images: [], title: "買い物", saved: saved() })).toBe(true);
  });
});

describe("keepDraft, told how to read what it holds", () => {
  test("reads it as it writes, not as it is told", async () => {
    let text = "一";
    let reads = 0;
    const kept = keepDraft(ME, TAB);
    kept.release();
    const read = () => {
      reads += 1;
      return { text, key: text };
    };
    kept.update(read);
    text = "一二";
    kept.update(read);
    text = "一二三";
    kept.update(read);
    expect(reads).toBe(0);
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS * 2);
    await settle();
    expect(await textOf()).toBe("一二三");
    expect(reads).toBe(1);
    kept.dispose();
  });
});

describe("the Todo's tab", () => {
  test("opened, it goes first and is shown; opened again, it is shown, not added twice", async () => {
    const { loadTabs, openTab, openTodoTab, showTab } = await import("@/lib/quick/draft");
    const { TODO_TAB_ID } = await import("@/lib/quick/todo-id");
    const first = (await loadTabs(ME)).active;
    await openTab(ME);
    const opened = await openTodoTab(ME);
    expect(opened.ids[0]).toBe(TODO_TAB_ID);
    expect(opened.active).toBe(TODO_TAB_ID);
    await showTab(ME, first);
    const again = await openTodoTab(ME);
    expect(again.ids.filter((id) => id === TODO_TAB_ID)).toHaveLength(1);
    expect(again.active).toBe(TODO_TAB_ID);
  });
});
