import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { UnrecordedDialog } from "@/components/vault/unrecorded-dialog";
import { useUnrecordedQuestion } from "@/lib/store/unrecorded-question";

describe("the notes a folder's unlock left for the person", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<UnrecordedDialog />));
  });

  afterEach(async () => {
    useUnrecordedQuestion.getState().answer([]);
    await act(async () => root.unmount());
    host.remove();
  });

  const boxes = () =>
    Array.from(
      document.querySelectorAll<HTMLInputElement>('[role="alertdialog"] input[type="checkbox"]'),
    );
  const button = (label: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (b) => b.textContent?.startsWith(label),
    )!;

  async function ask() {
    let answer: string[] | null = null;
    await act(async () => {
      void useUnrecordedQuestion
        .getState()
        .ask("仕事", [
          { noteId: "a", name: "議事録" },
          { noteId: "b", name: "日記" },
        ])
        .then((chosen) => (answer = chosen));
    });
    return () => answer;
  }

  test("named, none chosen to begin with: nothing to unlock until one is", async () => {
    const answer = await ask();
    expect(document.body.textContent).toContain("フォルダ「仕事」");
    expect(document.body.textContent).toContain("議事録");
    expect(document.body.textContent).toContain("日記");
    expect(boxes().map((box) => box.checked)).toEqual([false, false]);
    expect(button("選んだメモのロックを外す").disabled).toBe(true);

    await act(async () => boxes()[0]!.click());
    expect(button("選んだメモのロックを外す").textContent).toBe("選んだメモのロックを外す（1）");
    await act(async () => button("選んだメモのロックを外す").click());
    expect(answer()).toEqual(["a"]);
    expect(useUnrecordedQuestion.getState().question).toBeNull();
  });

  test("kept locked: none", async () => {
    const answer = await ask();
    await act(async () => boxes()[1]!.click());
    await act(async () => button("ロックしたままにする").click());
    expect(answer()).toEqual([]);
  });

  test("all of them, chosen at once", async () => {
    const answer = await ask();
    await act(async () => button("すべて選ぶ").click());
    expect(boxes().map((box) => box.checked)).toEqual([true, true]);
    await act(async () => button("選んだメモのロックを外す").click());
    expect(answer()).toEqual(["a", "b"]);
  });
});
