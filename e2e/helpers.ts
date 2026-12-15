import { type Locator, type Page, expect } from "@playwright/test";

const PASSWORD = "memoca-e2e-password";
/** Longest client-side debounce (title 400ms, editor flush 500ms) plus margin. */
const DEBOUNCE_MS = 1_500;

/**
 * Each test gets its own account, so one test's notes can never make another
 * test pass or fail. Sign-up goes through the auth API because the only button
 * in the interface is Google, which cannot run unattended.
 *
 * Requires the Convex deployment to have ALLOW_PASSWORD_AUTH=true, which is
 * never set in production.
 */
/**
 * An address of its own for each test's page, as each person has one. Better
 * Auth allows a few sign-ins a minute from one address, which the Convex
 * backend on this computer (scripts/e2e-local.sh), unlike the cloud's, holds
 * every test to as one: they all come from 127.0.0.1.
 */
async function ownAddress(page: Page): Promise<void> {
  const part = () => Math.floor(Math.random() * 254) + 1;
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `10.${part()}.${part()}.${part()}` });
}

export async function signUp(page: Page): Promise<string> {
  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@memoca.test`;
  await ownAddress(page);
  await page.goto("/");
  await keepListMode(page);
  await noWelcome(page);
  const status = await page.evaluate(
    async ([address, password]) => {
      const res = await fetch("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address, password, name: "E2E" }),
      });
      return res.status;
    },
    [email, PASSWORD],
  );
  expect(status, "sign-up should succeed").toBeLessThan(400);
  return email;
}

export async function signIn(page: Page, email: string): Promise<void> {
  await ownAddress(page);
  await page.goto("/");
  await keepListMode(page);
  await noWelcome(page);
  await page.evaluate(
    async ([address, password]) => {
      await fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address, password }),
      });
    },
    [email, PASSWORD],
  );
}

/**
 * A folder's notes in the list beside the sidebar, which the tests were
 * written against, unless this device has been set otherwise (the tests of
 * the explorer's mode set it first).
 */
async function keepListMode(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (localStorage.getItem("memoca:sidebar-mode") === null) {
      localStorage.setItem("memoca:sidebar-mode", "list");
    }
  });
}

/**
 * No welcome, nor note to try things in (lib/welcome), on this device: every
 * test's account is new, and the welcome would stand over what it tests.
 * e2e/onboarding.spec.ts, which tests the welcome, does not call this.
 */
async function noWelcome(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.setItem("memoca:welcome-off", "1"));
}

/** Folders' notes inside them in the sidebar, as VS Code's explorer shows files: the app's own default. */
export async function setExplorerMode(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.setItem("memoca:sidebar-mode", "explorer"));
}

export async function openApp(page: Page): Promise<void> {
  await page.goto("/app");
  // A heading, not the sidebar entry of the same name: the sidebar is in the
  // DOM but hidden on a phone, and would match first.
  await expect(
    page.getByRole("heading", { name: "すべてのメモ" }).first(),
  ).toBeVisible({ timeout: 20_000 });
}

const isNarrow = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

/**
 * The folder panel, scoped so queries cannot match the copy that is off screen.
 *
 * The sidebar is rendered twice: always-on for wide screens and inside a drawer
 * for phones. Both are in the DOM, so an unscoped lookup finds the hidden one
 * first and then waits forever for it to appear.
 */
export async function folderPanel(page: Page): Promise<Locator> {
  if (!isNarrow(page)) return page.locator("aside");

  // Match on the open state, not on visibility: Radix keeps the drawer mounted
  // while it animates out, so a plain visibility check can hand back an element
  // that is about to be removed.
  const open = page.locator('[role="dialog"][data-state="open"]');
  if ((await open.count()) === 0) {
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await showList(page);
    await page.getByRole("button", { name: "メニューを開く" }).first().click();
    await expect(open).toBeVisible();
    await settle(open);
  }
  return open;
}

/** Waits for every running animation inside an element to finish. */
/** Waits for every animation inside an element, such as a dialog opening. */
export async function settle(locator: Locator): Promise<void> {
  await locator.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}

/** Closes the folder drawer if it is open. */
/**
 * Every note's list, no folder chosen: the app's name atop the sidebar, or
 * ホーム in a phone's bottom bar (the sidebar has no row for it).
 */
export async function showAllNotes(page: Page): Promise<void> {
  if (isNarrow(page)) {
    await hideFolders(page);
    await page.getByRole("link", { name: "ホーム" }).filter({ visible: true }).first().click();
  } else {
    await page.locator("aside").getByRole("link", { name: "Memoca", exact: true }).click();
  }
  await expect.poll(() => new URL(page.url()).search).toBe("");
}

export async function hideFolders(page: Page): Promise<void> {
  if (!isNarrow(page)) return;
  const drawer = page.locator('[role="dialog"]');
  if ((await drawer.count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  }
}

/**
 * Leaves the editor so the note list is on screen again.
 *
 * Waits for the app to have rendered something first: straight after a reload
 * neither pane exists yet, and an immediate visibility check would report the
 * editor as absent and skip the step.
 */
export async function showList(page: Page): Promise<void> {
  if (!isNarrow(page)) return;
  const back = page.getByRole("button", { name: "戻る" });
  const newNote = page.getByRole("button", { name: "新しいメモ" }).first();
  await expect(back.or(newNote).first()).toBeVisible({ timeout: 25_000 });
  if (await back.isVisible()) {
    await back.click();
    await expect(newNote).toBeVisible();
  }
}

export function editor(page: Page) {
  return page.locator('[contenteditable="true"]').first();
}

/**
 * Waits until nothing is left to send.
 *
 * Local writes are debounced, so the indicator can briefly read "synced"
 * before the edit has even been queued. Requiring it to hold steady avoids
 * asserting on that gap.
 */
export async function waitForSynced(page: Page): Promise<void> {
  const badge = page
    .getByRole("status", { name: "同期済み" })
    .filter({ visible: true })
    .first();
  await page.waitForTimeout(DEBOUNCE_MS);
  await expect(badge).toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(800);
  await expect(badge).toBeVisible();
}

export async function createNote(page: Page, title: string, body?: string): Promise<void> {
  await showList(page);
  const openNote = () => new URL(page.url()).searchParams.get("n");
  const previous = openNote();
  await page.getByRole("button", { name: "新しいメモ" }).first().click();
  // The previous note stays open until the new one has been written locally,
  // so its title field is already visible. Filling it then renamed that note.
  await expect.poll(openNote).not.toBe(previous);
  const titleField = page.getByLabel("メモのタイトル");
  await expect(titleField).toHaveValue("");
  await titleField.fill(title);
  if (body) {
    await editor(page).click();
    await page.keyboard.type(body);
  }
  // Give the debounced title write and the editor flush time to land locally.
  await page.waitForTimeout(DEBOUNCE_MS);
}

/**
 * These only mean anything against a real build: the service worker is what
 * lets a navigation or a reload succeed with no network, and `next dev` does
 * not ship one.
 *
 * Waits for what a reload with no network actually needs: an active worker
 * with the /app shell in its cache. A fresh browser that opens /app straight
 * after signing up can finish loading it before the worker has installed, and
 * clients.claim() does not reliably take over a page that was still loading,
 * so that page never becomes controlled and the shell is never cached. For a
 * person the next load, such as the one after signing in, goes through the
 * worker. One reload here does the same.
 */
export async function offlineReady(page: Page): Promise<void> {
  await page.evaluate(() => navigator.serviceWorker.ready);
  const shellCached = () => page.evaluate(async () => Boolean(await caches.match("/app")));
  if (!(await shellCached())) {
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "すべてのメモ" }).first(),
    ).toBeVisible({ timeout: 20_000 });
  }
  await expect.poll(shellCached, { timeout: 30_000 }).toBe(true);
}

/* ------------------------------------------------------------ quick note */

/** The quick note's editor, in a page or a window of its own. */
export const quickField = (page: Page) => page.getByLabel("即席メモ", { exact: true });

/**
 * Says yes to what was sent into the quick note by its address (a share, a
 * shortcut): asked first, as any site can send it (share-question.tsx).
 */
export async function acceptShare(page: Page): Promise<void> {
  await page.getByRole("button", { name: "クイックメモに追加" }).click();
}

/** What the quick note holds: a line for each of its blocks. */
export function quickText(field: Locator): Promise<string> {
  return field.evaluate((element) =>
    Array.from(element.querySelectorAll(".bn-inline-content"), (line) => line.textContent ?? "").join(
      "\n",
    ),
  );
}

/** Waits for the quick note to hold just this, a line for each block. */
export async function expectQuickText(field: Locator, text: string): Promise<void> {
  await expect.poll(() => quickText(field)).toBe(text);
}

/** Writes this in the quick note, over what it held: a block for each line, as typed. */
export async function writeQuick(field: Locator, text: string): Promise<void> {
  const keyboard = field.page().keyboard;
  await field.click();
  await keyboard.press("ControlOrMeta+a");
  await keyboard.press("Backspace");
  for (const [at, line] of text.split("\n").entries()) {
    if (at > 0) await keyboard.press("Enter");
    if (line) await keyboard.insertText(line);
  }
}
