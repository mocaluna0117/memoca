import { expect, test } from "@playwright/test";
import { openApp, signUp } from "./helpers";

test.describe("お問い合わせ", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the same form everywhere");
  });

  test("from the front page, signed out: sent with an address to be answered at", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "お問い合わせ" }).click();
    await expect(page).toHaveURL(/\/contact$/);
    await page.getByLabel("お問い合わせの内容").fill("ログインの画面が出ません");
    const send = page.getByRole("button", { name: "送る" });
    await expect(send).toBeDisabled();
    await page.getByLabel("返信先のメールアドレス").fill("someone@example.com");
    await send.click();
    await expect(page.getByRole("status")).toContainText("送りました");
    await expect(page.getByRole("status")).toContainText("someone@example.com あてに");
  });

  test("in the app, from the settings and the sidebar: answered at the account's address", async ({ page }) => {
    const email = await signUp(page);
    await openApp(page);
    await page.goto("/app/settings");
    await page.getByRole("link", { name: "お問い合わせを送る" }).click();
    await expect(page).toHaveURL(/\/app\/contact\?from=settings$/);
    await expect(page.getByRole("heading", { name: "お問い合わせ", level: 1 })).toBeVisible();
    await expect(page.getByText(`アカウントのメールアドレス（${email}）`)).toBeVisible();
    await page.getByLabel("お問い合わせの内容").fill("タブが切り替わりません");
    await page.getByRole("button", { name: "送る" }).click();
    await expect(page.getByText("送りました。ありがとうございます。")).toBeVisible();

    // The sidebar's own way there.
    await page.goto("/app");
    await page.locator("[data-app-sidebar]").getByRole("link", { name: "お問い合わせ" }).click();
    await expect(page).toHaveURL(/\/app\/contact\?from=sidebar$/);
    await expect(page.getByLabel("お問い合わせの内容")).toBeVisible();
  });
});
