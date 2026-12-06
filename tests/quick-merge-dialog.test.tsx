import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { QuickTab } from "@/components/notes/quick-tabs";

const h = vi.hoisted(() => ({
  why: new Map<string, string | null>(),
  intoWhy: null as string | null,
  looked: [] as string[],
  fetched: [] as string[],
}));
vi.mock("@/lib/quick/merge", () => ({
  cannotMerge: async (id: string) => {
    h.looked.push(id);
    return h.why.get(id) ?? null;
  },
  cannotMergeInto: async () => h.intoWhy,
}));
vi.mock("@/lib/quick/todo", () => ({
  wholeBody: async (id: string) => {
    h.fetched.push(id);
  },
}));

import { MergeTabsDialog } from "@/components/notes/quick-merge";
import { QUICK_LIMITS, setQuickLimit } from "@/lib/quick/limits";

const tab = (id: string, text: string, images = 0): QuickTab => ({
  id,
  text,
  images,
  unsaved: true,
});

describe("このタブにまとめる", () => {
  let root: Root;
  let host: HTMLDivElement;
  let onMerge: ReturnType<
    typeof vi.fn<(ids: string[]) => Promise<{ tabId: string; why: "writing" } | null>>
  >;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    h.why = new Map();
    h.intoWhy = null;
    h.looked = [];
    h.fetched = [];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    onMerge = vi.fn(async () => null);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    localStorage.removeItem(QUICK_LIMITS.images.key);
  });

  const boxes = () =>
    Array.from(
      document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="checkbox"]'),
    );
  const rows = () =>
    Array.from(document.querySelectorAll('[role="dialog"] li')).map((row) => row.textContent);
  const confirm = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (found) => found.textContent?.startsWith("まとめる"),
    )!;
  const settle = () => act(async () => {});

  async function show(others: QuickTab[], into = tab("into", "買うもの", 1)) {
    await act(async () =>
      root.render(
        <MergeTabsDialog
          open
          into={into}
          others={others}
          engine={() => null}
          onCancel={() => {}}
          onMerge={onMerge}
        />,
      ),
    );
    await settle();
  }

  test("the others in the strip's order, none chosen; one that cannot be now says why and cannot be chosen", async () => {
    h.why.set("b", "writing");
    await show([tab("a", "牛乳"), tab("b", "卵"), tab("c", "", 2)]);
    expect(rows()).toEqual(["牛乳", "卵書いたばかりです（少し待つと選べます）", "画像 2 枚"]);
    expect(boxes().map((box) => box.checked)).toEqual([false, false, false]);
    expect(boxes().map((box) => box.disabled)).toEqual([false, true, false]);
    // Each fetched whole as the dialog opens.
    expect(h.fetched).toEqual(["a", "b", "c"]);
    expect(confirm().disabled).toBe(true);

    await act(async () => boxes()[2]!.click());
    await act(async () => boxes()[0]!.click());
    expect(confirm().textContent).toBe("まとめる（2）");
    await act(async () => confirm().click());
    // In the strip's order, not the order chosen in.
    expect(onMerge).toHaveBeenCalledWith(["a", "c"]);
  });

  test("one written in a moment ago can be chosen once it is looked at again; those that could are not looked at again", async () => {
    h.why.set("b", "writing");
    await show([tab("a", "牛乳"), tab("b", "卵")]);
    expect(boxes()[1]!.disabled).toBe(true);
    h.why.set("b", null);
    h.looked = [];
    await act(async () => vi.advanceTimersByTime(2_000));
    await settle();
    expect(h.looked).toEqual(["b"]);
    expect(boxes()[1]!.disabled).toBe(false);
  });

  test("past the most images one quick note takes: said, before it is done", async () => {
    setQuickLimit("images", 3);
    await show([tab("a", "写真", 2), tab("b", "メモ")]);
    expect(document.body.textContent).not.toContain("上限");
    await act(async () => boxes()[0]!.click());
    // 3 of 3: not past it.
    expect(document.body.textContent).not.toContain("上限");
    setQuickLimit("images", 2);
    await settle();
    expect(document.body.textContent).toContain(
      "まとめると画像が 3 枚になり、上限の 2 枚を超えます",
    );
  });

  test("a tab refused as まとめる is pressed: said why on its row, no longer chosen, and looked at again", async () => {
    await show([tab("a", "牛乳"), tab("b", "卵")]);
    await act(async () => boxes()[0]!.click());
    await act(async () => boxes()[1]!.click());
    onMerge.mockResolvedValueOnce({ tabId: "b", why: "writing" });
    await act(async () => confirm().click());
    await settle();
    expect(rows()[1]).toBe("卵書いたばかりです（少し待つと選べます）");
    expect(boxes().map((box) => box.checked)).toEqual([true, false]);
    expect(boxes()[1]!.disabled).toBe(true);
    expect(confirm().textContent).toBe("まとめる（1）");
    // Looked at again, a moment later, as one not ready.
    h.looked = [];
    await act(async () => vi.advanceTimersByTime(2_000));
    await settle();
    expect(h.looked).toEqual(["b"]);
    expect(boxes()[1]!.disabled).toBe(false);
  });

  test("images only, into a tab with nothing in it: said so, まとめる not to be pressed", async () => {
    await show([tab("a", "", 2), tab("b", "メモ")], tab("into", "", 0));
    await act(async () => boxes()[0]!.click());
    expect(document.body.textContent).toContain(
      "画像だけのタブは、何も書いていないタブにはまとめられません",
    );
    expect(confirm().disabled).toBe(true);
    // With words among them, it can.
    await act(async () => boxes()[1]!.click());
    expect(document.body.textContent).not.toContain("画像だけのタブは");
    expect(confirm().disabled).toBe(false);
  });

  test("into a tab closed meanwhile, or not ready yet: said so", async () => {
    h.intoWhy = "gone";
    await show([tab("a", "牛乳")]);
    expect(document.body.textContent).toContain("このタブは閉じられたか、まだ用意ができていません");
    expect(confirm().disabled).toBe(true);
  });

  test("into a tab whose note is locked: said so, nothing to choose", async () => {
    h.intoWhy = "locked";
    await show([tab("a", "牛乳")]);
    expect(document.body.textContent).toContain("ほかのタブをまとめられません");
    expect(boxes()).toHaveLength(0);
    expect(confirm().disabled).toBe(true);
  });
});
