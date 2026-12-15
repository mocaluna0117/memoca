import { expect, type Page, test } from "@playwright/test";
import { acceptShare, expectQuickText, openApp, quickField, signUp, writeQuick } from "./helpers";

const WINDOW = "popup,width=380,height=460";

const field = quickField;
const tabs = (page: Page) => page.getByRole("tab");
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

/** Opens a tab with + and writes in it. */
async function newTab(page: Page, text: string) {
  await page.getByRole("button", { name: "新しいタブ" }).click();
  await expectQuickText(field(page), "");
  await writeQuick(field(page), text);
}

test.describe("the quick note's tabs, in a window of its own", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "a window of its own, on a computer");
  });

  test("each its own draft, named by its first line, kept as they are switched and when the window opens again", async ({
    page,
    context,
  }) => {
    await signUp(page);
    await openApp(page);
    const opened = context.waitForEvent("page");
    await page.evaluate((features) => window.open("/quick?window=1", "memoca-quick", features), WINDOW);
    const quick = await opened;
    await writeQuick(field(quick), "買い物\n牛乳");
    await expect(tab(quick, "買い物")).toHaveAttribute("aria-selected", "true");
    await newTab(quick, "電話する");
    await newTab(quick, "アイデア");
    await expect(tabs(quick)).toHaveText(["買い物", "電話する", "アイデア"]);

    await tab(quick, "買い物").click();
    await expectQuickText(field(quick), "買い物\n牛乳");

    // Put away and opened again: every tab back.
    // The window may be gone before the key is done with.
    await Promise.all([quick.waitForEvent("close"), field(quick).press("Escape").catch(() => undefined)]);
    const again = context.waitForEvent("page");
    await page.evaluate((features) => window.open("/quick?window=1", "memoca-quick", features), WINDOW);
    const reopened = await again;
    await expect(tabs(reopened)).toHaveText(["買い物", "電話する", "アイデア"]);
    await tab(reopened, "アイデア").click();
    await expectQuickText(field(reopened), "アイデア");

    // Fits the window: the tabs scroll, the page does not.
    expect(
      await reopened.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test("as many tabs as there may be: + says so, rather than doing nothing; the device's own empty one gives its place", async ({
    page,
  }) => {
    test.slow();
    await signUp(page);
    // The limit as set on this device (Settings), not the default, which may change.
    await page.evaluate(() => localStorage.setItem("memoca:quick-max-tabs", "20"));
    await page.goto("/quick?window=1");
    await expect(field(page)).toBeVisible({ timeout: 25_000 });
    const tabs = page.getByRole("tab");
    const plus = page.getByRole("button", { name: "新しいタブ" });
    // The first tab left empty (the one made for this device), and 19 written in: 19 in sight.
    for (let i = 1; i <= 19; i += 1) {
      await newTab(page, `タブ ${i}`);
      await expect(tabs.filter({ hasText: new RegExp(`^タブ ${i}$`) })).toHaveCount(1);
    }
    await expect(tabs).toHaveCount(19);
    // One more is opened (19 in sight left + doing nothing): 20.
    await newTab(page, "タブ 20");
    await expect(tabs).toHaveCount(20);
    // Then no more, and it is said.
    await plus.click();
    await expect(page.getByText("タブは 20 個までです")).toBeVisible();
    await expect(tabs).toHaveCount(20);
    await expectQuickText(field(page), "タブ 20");
  });

  test("a tab saved stays as it is; saved again after more is written, the same note is", async ({ page }) => {
    await signUp(page);
    await page.goto("/quick?window=1");
    await writeQuick(field(page), "一つ目");
    await newTab(page, "二つ目");
    await field(page).press("ControlOrMeta+Enter");
    await expect(page.getByRole("status")).toContainText("保存しました");
    await expect(tabs(page)).toHaveText(["一つ目", "二つ目"]);
    await expectQuickText(field(page), "二つ目");
    await expect(page.getByRole("button", { name: "保存" })).toBeDisabled();

    await writeQuick(field(page), "二つ目\n書き足し");
    await field(page).press("ControlOrMeta+Enter");
    await expect(page.getByRole("status")).toContainText("保存しました");
    // Closed now, with all of it saved: nothing asked.
    await page.getByRole("button", { name: "二つ目 のタブを閉じる" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(tabs(page)).toHaveText(["一つ目"]);

    // One note, holding what was saved last.
    await page.goto("/app");
    const rows = page.locator("[data-note-row]").filter({ hasText: "二つ目" });
    await expect(rows.first()).toBeVisible({ timeout: 20_000 });
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    await expect(page.locator('[contenteditable="true"]').first()).toContainText("書き足し");
  });

  test("closed with something in it, asked first: kept, let go of, or saved", async ({ page }) => {
    await signUp(page);
    await page.goto("/quick?window=1");
    await writeQuick(field(page), "一つ目");
    await newTab(page, "二つ目");
    const dialog = page.getByRole("alertdialog");

    await page.getByRole("button", { name: "二つ目 のタブを閉じる" }).click();
    await expect(dialog).toContainText("「二つ目」には、保存していない内容があります");
    // Esc closes the question, not the window.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(tabs(page)).toHaveText(["一つ目", "二つ目"]);

    await page.getByRole("button", { name: "二つ目 のタブを閉じる" }).click();
    await dialog.getByRole("button", { name: "保存せずに閉じる" }).click();
    await expect(tabs(page)).toHaveText(["一つ目"]);

    await newTab(page, "三つ目");
    await page.getByRole("button", { name: "三つ目 のタブを閉じる" }).click();
    await dialog.getByRole("button", { name: "保存して閉じる" }).click();
    await expect(tabs(page)).toHaveText(["一つ目"]);
    await expect(page.getByRole("status")).toContainText("保存しました");

    await page.goto("/app");
    await expect(page.locator("[data-note-row]").filter({ hasText: "三つ目" }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator("[data-note-row]").filter({ hasText: "二つ目" })).toHaveCount(0);
  });
});

test.describe("the quick note's tabs, more than fit", () => {
  test("are scrolled sideways by a mouse's wheel, as by a trackpad", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "a mouse's wheel");
    await signUp(page);
    await page.setViewportSize({ width: 380, height: 460 });
    await page.goto("/quick?window=1");
    for (let made = 0; made < 8; made += 1) {
      await page.getByRole("button", { name: "新しいタブ" }).click();
    }
    const strip = page.getByRole("tablist");
    const left = () => strip.evaluate((element) => element.scrollLeft);
    // The last opened shown (the strip drawn anew with it), and in sight:
    // the strip scrolled to its end, and staying there.
    await expect(page.getByRole("tab").last()).toHaveAttribute("aria-selected", "true");
    await expect.poll(left).toBeGreaterThan(0);
    await expect.poll(async () => {
      const first = await left();
      await page.waitForTimeout(200);
      return first > 0 && first === (await left());
    }).toBe(true);
    const end = await left();
    await strip.hover();
    await page.mouse.wheel(0, -300);
    await expect.poll(left).toBeLessThan(end);
    const back = await left();
    await page.mouse.wheel(0, 200);
    await expect.poll(left).toBeGreaterThan(back);
  });
});

test.describe("the quick note's tab closed, named by a long run of letters", () => {
  test("is asked about in a dialog that stays on the screen, its name wrapped and cut short", async ({ page }, testInfo) => {
    await signUp(page);
    await page.goto("/quick?window=1");
    // A first line with no place to break it: a URL, or letters typed at random.
    const long = "@d'wgDwdG.dGwdgwpdwpdwpdgWdwgDwgd'wgdt.@dt.dg.dg.dg.dgw'dgw'dwg'd.gd'w@dwgDwgd'wgdt";
    await writeQuick(quickField(page), `${long}\n二行目`);
    await page.getByRole("button", { name: "新しいタブ" }).click();
    await page.getByRole("button", { name: new RegExp(`のタブを閉じる$`) }).first().click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    const viewport = page.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    // Nothing inside it wider than it.
    const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: testInfo.outputPath("close-long-name.png") });
  });
});

test.describe("the quick note's tabs, on a phone", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the page of a phone");
  });

  test("tabs as on a computer; saved, the note opens, the tabs kept", async ({ page }) => {
    await signUp(page);
    await page.goto("/quick");
    await writeQuick(field(page), "一つ目");
    await newTab(page, "二つ目");
    await expect(tabs(page)).toHaveText(["一つ目", "二つ目"]);
    await page.getByRole("button", { name: "保存" }).click();
    await expect(page).toHaveURL(/\/app\?n=/);

    // Back: the tabs as they were, the one saved as it was.
    await page.goto("/quick");
    await expect(tabs(page)).toHaveText(["一つ目", "二つ目"]);
    await expectQuickText(field(page), "二つ目");
  });

  test("what is shared goes into a tab of its own, the draft left as it is", async ({ page }) => {
    await signUp(page);
    await page.goto("/quick");
    await writeQuick(field(page), "書きかけ");
    // Written before the share arrives.
    await page.waitForTimeout(800);
    await page.goto(`/quick?${new URLSearchParams({ text: "共有された文" })}`);
    await acceptShare(page);
    await expectQuickText(field(page), "共有された文");
    await expect(tabs(page)).toHaveText(["書きかけ", "共有された文"]);
  });
});

test("a tab pressed is shown at once, with no click after the press", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "a pointer's press, on a computer");
  await signUp(page);
  await page.goto("/quick?window=1");
  await writeQuick(field(page), "一つ目");
  await newTab(page, "二つ目");
  await expect(tab(page, "二つ目")).toHaveAttribute("aria-selected", "true");
  // As the Mac desktop app's WebKit now and then hands a press over after its
  // release: the press alone, no click to go by.
  await tab(page, "一つ目").dispatchEvent("pointerdown", { button: 0, pointerType: "mouse" });
  await expect(tab(page, "一つ目")).toHaveAttribute("aria-selected", "true");
  await expectQuickText(field(page), "一つ目");
});
