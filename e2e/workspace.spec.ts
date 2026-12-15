import { expect, test } from "@playwright/test";
import {
  createNote,
  editor,
  expectQuickText,
  offlineReady,
  openApp,
  quickField,
  signUp,
  waitForSynced,
  writeQuick,
} from "./helpers";
import { createVaultInSettings } from "./vault-helpers";

test.describe("the workspace", () => {
  test("going to the quick note and back leaves the vault open", async ({ page }, testInfo) => {
    // The quick note is reached from the phone's bottom bar; a computer gets its own way in later.
    test.skip(testInfo.project.name !== "mobile", "the bottom bar is the phone's");
    await signUp(page);
    await openApp(page);
    await createVaultInSettings(page);
    const open = page.getByText("金庫：開いています");
    await expect(open).toBeVisible();

    // Within the app, not a page load: the vault would close with one.
    const bar = page.getByRole("navigation").filter({ visible: true }).last();
    await bar.getByRole("link", { name: "即席メモ" }).click();
    await expect(page.getByLabel("即席メモ", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "戻る" }).click();
    await expect(page).toHaveURL(/\/app$/);
    await bar.getByRole("link", { name: "設定" }).click();
    await expect(open).toBeVisible();
  });

  test("the quick note from the bottom bar and back again, saved and all, asks the server for no page", async ({
    page,
    context,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the bottom bar is the phone's");
    await signUp(page);
    await openApp(page);
    // Pages asked of our server: a load, or the router's payload for one.
    const asked: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin !== new URL(page.url()).origin) return;
      if (request.isNavigationRequest() || request.headers()["rsc"] || url.searchParams.has("_rsc")) {
        asked.push(`${request.method()} ${url.pathname}${url.search}`);
      }
    });

    const bar = page.getByRole("navigation").filter({ visible: true }).last();
    await bar.getByRole("link", { name: "即席メモ" }).click();
    await expect(page).toHaveURL(/\/quick$/);
    await expect(page).toHaveTitle("即席メモ · Memoca");
    await writeQuick(quickField(page), "その場で開いた");
    await page.getByRole("main").getByRole("button", { name: "戻る", exact: true }).click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.getByRole("heading", { name: "すべてのメモ" }).first()).toBeVisible();
    await expect(page).toHaveTitle("メモ · Memoca");
    // Back, and forward, as the browser's buttons do.
    await page.goBack();
    await expect(page).toHaveURL(/\/quick$/);
    await expectQuickText(quickField(page), "その場で開いた");
    await page.goBack();
    await expect(page.getByRole("heading", { name: "すべてのメモ" }).first()).toBeVisible();
    await page.goForward();
    await expectQuickText(quickField(page), "その場で開いた");
    // Saved: the note opened among the notes.
    await page.getByRole("button", { name: "保存" }).click();
    await expect(page).toHaveURL(/\/app\?n=/);
    await expect(editor(page)).toContainText("その場で開いた");
    expect(asked).toEqual([]);

    // Loaded as a page, the quick note is its own route's, and left by the router.
    await page.goto("/quick");
    await expect(quickField(page)).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "戻る", exact: true }).click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.getByRole("heading", { name: "すべてのメモ" }).first()).toBeVisible();

    // Opened with no network, there and back all the same: the quick note's
    // code from what the service worker keeps, not yet in the page.
    await offlineReady(page);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "すべてのメモ" }).first()).toBeVisible();
    await bar.getByRole("link", { name: "即席メモ" }).click();
    await expectQuickText(quickField(page), "その場で開いた");
    await page.getByRole("main").getByRole("button", { name: "戻る", exact: true }).click();
    await expect(page.getByRole("heading", { name: "すべてのメモ" }).first()).toBeVisible();
    await context.setOffline(false);
  });

  test("the network coming back does not reload the page, or lose what is being written", async ({
    page,
    context,
  }) => {
    await signUp(page);
    await openApp(page);
    await offlineReady(page);
    await createNote(page, "書きかけ");
    await waitForSynced(page);
    await page.evaluate(() => {
      (window as unknown as { stayed: boolean }).stayed = true;
    });

    await context.setOffline(true);
    await editor(page).click();
    await page.keyboard.type("つながる直前に書いた");
    // Straight back, before the edit has been saved: nothing throws it away.
    await context.setOffline(false);
    await waitForSynced(page);

    expect(await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(
      true,
    );
    await expect(editor(page)).toContainText("つながる直前に書いた");
  });
});
