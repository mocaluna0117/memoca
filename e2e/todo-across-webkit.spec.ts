import { expect, type Page, test } from "@playwright/test";
import { signUp } from "./helpers";

/** The Mac desktop app's engine and user agent (desktop/src-tauri/src/window.rs). */
test.use({
  browserName: "webkit",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) MemocaShell/0.4.21 (macos)",
});

const todo = (page: Page) => page.getByLabel("Todo", { exact: true });
const items = (page: Page) =>
  todo(page).evaluate((root) =>
    [...root.querySelectorAll('.bn-block-content[data-content-type="checkListItem"]')].map(
      (item) => item.querySelector(".bn-inline-content")?.textContent ?? "",
    ),
  );

/** Writes the Todo afresh: these items, one a line. */
async function write(page: Page, ...lines: string[]) {
  await todo(page).locator(".bn-inline-content").first().click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.press("Backspace");
  for (const [at, line] of lines.entries()) {
    if (at > 0) await page.keyboard.press("Enter");
    await page.keyboard.insertText(line);
  }
  await expect.poll(() => items(page)).toEqual(lines);
}

/** Selects, as a drag would, from one item's text, `offset` in, to another's. */
async function select(page: Page, from: string, fromOffset: number, to: string, toOffset: number) {
  await todo(page).evaluate(
    (root, [from, fromOffset, to, toOffset]) => {
      const textOf = (text: string) =>
        [...root.querySelectorAll(".bn-inline-content")].find((line) => line.textContent === text)!.firstChild!;
      const range = document.createRange();
      range.setStart(textOf(from as string), fromOffset as number);
      range.setEnd(textOf(to as string), toOffset as number);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    },
    [from, fromOffset, to, toOffset],
  );
  await page.waitForTimeout(100);
}

test("a selection over the Todo's items: deleted, typed over, or Enter pressed over, none joined", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "the Mac desktop app's window");
  await signUp(page);
  await page.goto("/quick?window=1");
  await page.getByRole("button", { name: "Todo を開く" }).click();
  await expect(todo(page)).toBeVisible();

  await write(page, "牛乳を買う", "卵", "パンを焼く");
  await select(page, "牛乳を買う", 2, "パンを焼く", 2);
  await page.keyboard.press("Backspace");
  await expect.poll(() => items(page)).toEqual(["牛乳", "を焼く"]);

  await write(page, "牛乳を買う", "パンを焼く");
  await select(page, "牛乳を買う", 2, "パンを焼く", 2);
  await page.keyboard.press("Delete");
  await expect.poll(() => items(page)).toEqual(["牛乳", "を焼く"]);

  // A key's character (its keydown first), and text put in with no key (as dictation).
  await write(page, "牛乳を買う", "パンを焼く");
  await select(page, "牛乳を買う", 2, "パンを焼く", 2);
  await page.keyboard.type("x");
  await expect.poll(() => items(page)).toEqual(["牛乳x", "を焼く"]);
  await write(page, "牛乳を買う", "パンを焼く");
  await select(page, "牛乳を買う", 2, "パンを焼く", 2);
  await page.keyboard.insertText("と");
  await expect.poll(() => items(page)).toEqual(["牛乳と", "を焼く"]);

  await write(page, "牛乳を買う", "パンを焼く");
  await select(page, "牛乳を買う", 2, "パンを焼く", 2);
  await page.keyboard.press("Enter");
  await expect.poll(() => items(page)).toEqual(["牛乳", "", "を焼く"]);
});
