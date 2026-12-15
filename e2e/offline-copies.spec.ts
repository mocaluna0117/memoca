import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { BUILD_HEADER } from "../src/lib/pwa/shells";
import {
  acceptShare,
  createNote,
  expectQuickText,
  offlineReady,
  openApp,
  quickField,
  signUp,
  waitForSynced,
} from "./helpers";

/** The service worker's one copy each of /app and /quick. */
const SHELL = "memoca-shell";

/** What the sign-in page says, and no other page does. */
const SIGN_IN = "Google でログイン";

/** A text no page of the app holds, to look for on the device. */
const unique = () => `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Waits for the service worker to be in charge of the page, and done with
 * starting: what it does then, on copies put in place since, would be taken
 * for what the test is about. A first visit can finish loading before it has
 * installed, and is not reliably taken over (see offlineReady); the next
 * load is.
 */
async function workerInCharge(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const worker = (await navigator.serviceWorker.ready).active!;
    if (worker.state === "activated") return;
    await new Promise<void>((resolve) =>
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") resolve();
      }),
    );
  });
  const inCharge = () => page.evaluate(() => navigator.serviceWorker.controller !== null);
  if (!(await inCharge())) await page.reload();
  await expect.poll(inCharge).toBe(true);
}

/** What `cache` keeps for `address`, if anything: its status, and the page's title. */
async function kept(page: Page, cache: string, address: string) {
  return page.evaluate(
    async ([name, key]) => {
      if (!(await caches.has(name))) return null;
      const response = await (await caches.open(name)).match(key);
      if (!response) return null;
      const title = /<title>([^<]*)<\/title>/.exec(await response.text())?.[1] ?? null;
      return { status: response.status, title };
    },
    [cache, address],
  );
}

/**
 * Every address the device keeps something for, outside the precache, and
 * whether what it keeps is the way to sign in rather than the page: a
 * redirect left for the browser to follow (status 0), or the sign-in page.
 */
async function keptPages(page: Page) {
  return page.evaluate(async (signIn) => {
    const found: { cache: string; address: string; signIn: boolean }[] = [];
    for (const name of await caches.keys()) {
      if (name.includes("precache")) continue;
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const response = await cache.match(request);
        if (!response) continue;
        const url = new URL(request.url);
        const html = response.headers.get("Content-Type")?.includes("text/html") ?? false;
        found.push({
          cache: name,
          address: url.pathname + url.search,
          signIn: response.status === 0 || (html && (await response.text()).includes(signIn)),
        });
      }
    }
    return found;
  }, SIGN_IN);
}

/** The caches, and the addresses in them, whose address or content holds `text`. */
async function holding(page: Page, text: string): Promise<string[]> {
  return page.evaluate(async (needle) => {
    const found: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const body = (await (await cache.match(request))?.text()) ?? "";
        if (request.url.includes(needle) || body.includes(needle))
          found.push(`${name} ${request.url}`);
      }
    }
    return found;
  }, text);
}

/** Puts stand-ins, saying `text`, where the shells are kept: of `build`, if given. */
async function standInShells(page: Page, text: string, build?: string): Promise<void> {
  await page.evaluate(
    async ([name, marker, header, of]) => {
      const cache = await caches.open(name);
      for (const address of ["/app", "/quick"]) {
        await cache.put(
          address,
          new Response(`<!DOCTYPE html><title>${marker}</title>`, {
            headers: { "Content-Type": "text/html", ...(of ? { [header]: of } : {}) },
          }),
        );
      }
    },
    [SHELL, text, BUILD_HEADER, build ?? ""],
  );
}

/** The build the server and its worker are of (/api/build). */
async function currentBuild(page: Page): Promise<string> {
  return page.evaluate(async () => ((await (await fetch("/api/build")).json()) as { build: string }).build);
}

/** What the kept copy of `address` says of itself: its build and when the server sent it. */
async function keptFacts(page: Page, address: string) {
  return page.evaluate(
    async ([name, key, header]) => {
      const response = await (await caches.open(name)).match(key);
      return response
        ? { build: response.headers.get(header), date: response.headers.get("Date") }
        : null;
    },
    [SHELL, address, BUILD_HEADER],
  );
}

/**
 * What SerwistProvider sends the worker once the app has moved to an address
 * within itself, or when the network comes back (cacheOnNavigation): keep
 * these. Resolves once the worker has fetched them.
 */
async function askToKeep(page: Page, urls: string[]): Promise<void> {
  await page.evaluate(
    (urlsToCache) =>
      new Promise<void>((resolve) => {
        const reply = new MessageChannel();
        reply.port1.onmessage = () => resolve();
        navigator.serviceWorker.controller!.postMessage(
          { type: "CACHE_URLS", payload: { urlsToCache } },
          [reply.port2],
        );
      }),
    urls,
  );
}

/**
 * Stands in for the next deploy: the same worker installed again from another
 * address, which the browser takes for a new version, so it installs and
 * starts as one would. Resolves once it has started.
 */
async function newVersion(page: Page, tag: string): Promise<void> {
  await page.evaluate(
    async (script) => {
      const registration = await navigator.serviceWorker.register(script, {
        scope: "/",
        type: "module",
      });
      const worker = registration.installing ?? registration.waiting ?? registration.active!;
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          if (worker.state === "activated") resolve();
          if (worker.state === "redundant") reject(new Error("the new worker did not install"));
        };
        worker.addEventListener("statechange", check);
        check();
      });
    },
    `/serwist/sw.js?${new URLSearchParams({ version: tag })}`,
  );
}

test.describe("what the device keeps for offline use", () => {
  test("the quick note, only ever opened from the bottom bar, takes a share with no network", async ({
    page,
    context,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the bottom bar is the phone's");
    await signUp(page);
    await openApp(page);
    await offlineReady(page);

    // Within the app, not a page load: kept only because the app asks for it.
    const bar = page.getByRole("navigation").filter({ visible: true }).last();
    await bar.getByRole("link", { name: "即席メモ" }).click();
    await expect(quickField(page)).toBeVisible();
    await expect.poll(async () => (await kept(page, SHELL, "/quick"))?.status).toBe(200);

    // Android's share sheet with no network: the quick note loaded with the text.
    await context.setOffline(true);
    const text = "圏外で共有した文章";
    await page.goto(`/quick?${new URLSearchParams({ text })}`);
    await acceptShare(page);
    await expectQuickText(quickField(page), text);
  });

  test("a text shared into the quick note is kept nowhere on the device", async ({ page }) => {
    await signUp(page);
    await openApp(page);
    await offlineReady(page);

    const secret = unique();
    const text = `あとで読む ${secret}`;
    await page.goto(`/quick?${new URLSearchParams({ text })}`);
    await acceptShare(page);
    await expectQuickText(quickField(page), text);
    // Whatever the worker would have kept of the load, it has by now.
    await page.waitForTimeout(1_000);
    expect(await holding(page, secret)).toEqual([]);
  });

  test("signing out forgets the account's pages and files, and keeps the app's own", async ({
    page,
  }) => {
    await signUp(page);
    await openApp(page);
    await offlineReady(page);
    await page.goto("/app/settings");
    await expect
      .poll(async () => (await kept(page, "memoca-pages", "/app/settings"))?.status)
      .toBe(200);
    // A file once shown: a stand-in will do. (The reading dictionary is
    // kept nowhere, so there is none to keep.)
    await page.evaluate(async () => {
      await (
        await caches.open("memoca-media")
      ).put("https://e2e.convex.cloud/api/storage/e2e", new Response("an image"));
    });

    await page.getByRole("button", { name: "ログアウト", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");

    const left = await keptPages(page);
    expect(left.filter(({ address }) => /^\/(app|quick)\b/.test(address))).toEqual([]);
    expect(await page.evaluate(() => caches.has("memoca-media"))).toBe(false);
    const offlinePageKept = await page.evaluate(async () => {
      for (const name of await caches.keys()) {
        if (!name.includes("precache")) continue;
        for (const request of await (await caches.open(name)).keys()) {
          if (new URL(request.url).pathname === "/offline") return true;
        }
      }
      return false;
    });
    expect(offlinePageKept).toBe(true);
  });

  test("a new version fetches the shells kept again, as its own", async ({ page }) => {
    await signUp(page);
    await openApp(page);
    await offlineReady(page);
    await page.goto("/quick");
    await expect.poll(async () => (await kept(page, SHELL, "/quick"))?.status).toBe(200);
    // As an earlier version kept them, pointing to files the new one has not.
    await standInShells(page, "an earlier version's");

    await newVersion(page, "signed-in");
    expect(await kept(page, SHELL, "/app")).toEqual({ status: 200, title: "メモ · Memoca" });
    expect(await kept(page, SHELL, "/quick")).toEqual({ status: 200, title: "即席メモ · Memoca" });
  });

  test("opened signed out, a page is not kept as the way to sign in", async ({ page }) => {
    await page.goto("/");
    await workerInCharge(page);

    for (const address of ["/app", "/quick", "/app/settings"]) {
      await page.goto(address);
      await expect(page).toHaveURL(/\/sign-in\?/);
    }
    // And asked to keep them, as after moving to them within the app.
    await askToKeep(page, ["/app", "/quick", "/app/settings"]);
    await page.waitForTimeout(1_000);

    expect((await keptPages(page)).filter(({ signIn }) => signIn)).toEqual([]);
  });

  test("nor does it replace a shell, when one of this version's opened first", async ({ page }) => {
    await page.goto("/");
    await workerInCharge(page);
    const build = await currentBuild(page);
    await standInShells(page, "kept while signed in", build);

    // Opened from the stand-in, which has no app in it to send anyone to
    // sign in: the server's answer, a redirect, is all there is to keep.
    await page.goto("/app");
    await expect(page).toHaveTitle("kept while signed in");
    await page.waitForTimeout(1_000);
    expect((await kept(page, SHELL, "/app"))?.title).toBe("kept while signed in");
  });

  test("nor is what was shared kept with the sign-in page it waits on", async ({ page }) => {
    await page.goto("/");
    await workerInCharge(page);

    const secret = unique();
    await page.goto(`/quick?${new URLSearchParams({ text: `あとで読む ${secret}` })}`);
    await expect(page).toHaveURL(/\/sign-in\?/);
    await expect(page.getByRole("button", { name: SIGN_IN })).toBeVisible();
    await page.waitForTimeout(1_000);
    expect(await holding(page, secret)).toEqual([]);
  });

  test("with no network, a shell never kept opens the offline page", async ({ page, context }) => {
    await page.goto("/");
    await workerInCharge(page);

    await context.setOffline(true);
    await page.goto(`/quick?${new URLSearchParams({ text: "圏外で共有した文章" })}`);
    await expect(page.getByText("この画面はまだ端末に保存されていません")).toBeVisible();
  });

  test("a new version lets go of a shell that now sends to sign in, and of pages an earlier one kept", async ({
    page,
  }) => {
    await page.goto("/");
    await workerInCharge(page);
    await standInShells(page, "kept while signed in");
    // Where the default rules kept pages before: the sign-in page, with a share.
    await page.evaluate(async () => {
      await (
        await caches.open("others")
      ).put(
        "/sign-in?next=%2Fquick%3Ftext%3Dold",
        new Response("an earlier version's", { headers: { "Content-Type": "text/html" } }),
      );
    });

    await newVersion(page, "signed-out");
    expect(await kept(page, SHELL, "/app")).toBeNull();
    expect(await kept(page, SHELL, "/quick")).toBeNull();
    expect(await page.evaluate(() => caches.has("others"))).toBe(false);
  });

  test("a shell loaded is rendered by the server once", async ({ page, context }) => {
    await page.goto("/");
    await workerInCharge(page);

    // Beyond the navigation itself: the browser's preload of it, and anything
    // the worker would fetch again.
    const asked: string[] = [];
    context.on("request", (request) => {
      if (request.serviceWorker() && new URL(request.url()).pathname === "/app") {
        asked.push(request.headers()["service-worker-navigation-preload"] ? "preload" : "again");
      }
    });
    await page.goto("/app");
    await expect(page).toHaveURL(/\/sign-in\?/);
    expect(asked).toEqual(["preload"]);
  });
});

/** Waits for the worker to keep `address` as this version's: sent by the server, which says its build. */
async function keptAsThisVersion(page: Page, address: string): Promise<void> {
  const build = await currentBuild(page);
  await expect.poll(async () => (await keptFacts(page, address))?.build).toBe(build);
}

/** A signed-in account whose /app the worker keeps, as this version's. */
async function keptForAnAccount(page: Page): Promise<void> {
  await signUp(page);
  await openApp(page);
  await workerInCharge(page);
  // Loaded with the worker in charge: kept.
  await openApp(page);
  await keptAsThisVersion(page, "/app");
}

/** From the next page on, remembers whether the page ever said `text`, in its words or its labels. */
async function watchFor(context: BrowserContext, text: string): Promise<void> {
  await context.addInitScript((needle) => {
    const here = window as unknown as { sawIt?: boolean };
    const look = () => {
      if (
        document.documentElement?.textContent?.includes(needle) ||
        document.querySelector(`[aria-label*="${needle}"]`)
      ) {
        here.sawIt = true;
      }
    };
    new MutationObserver(look).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  }, text);
}

test.describe("opening from the copy kept", () => {
  test("a shell of this version's opens from the copy kept, which the server's page then replaces", async ({
    page,
  }) => {
    await keptForAnAccount(page);
    const build = await currentBuild(page);
    // The copy kept, told apart from the server's page: opened all the same,
    // network or not, as it is of this version.
    await standInShells(page, "the copy kept", build);
    await page.goto("/app");
    await expect(page).toHaveTitle("the copy kept");
    // The server's page, asked for as well, kept in its place for the next load.
    await expect.poll(async () => (await kept(page, SHELL, "/app"))?.title).toBe("メモ · Memoca");
    await openApp(page);
  });

  test("one of another version's waits for the server, as every load did before", async ({
    page,
  }) => {
    await keptForAnAccount(page);
    // As an earlier version kept it, its files gone from this worker.
    await standInShells(page, "an earlier version's", "an earlier build");
    await openApp(page);
    await expect(page).toHaveTitle("メモ · Memoca");
    await expect.poll(async () => (await keptFacts(page, "/app"))?.build).toBe(await currentBuild(page));
  });

  test("opened with the token kept no longer good, it syncs, with no wait for sign-in shown", async ({
    page,
    context,
  }) => {
    await keptForAnAccount(page);
    // The token the kept page carries, made one the server turns down, as
    // it does one that ran out: its signature another.
    const spoiled = await page.evaluate(async (name) => {
      const cache = await caches.open(name);
      const response = (await cache.match("/app"))!;
      const html = await response.text();
      let count = 0;
      const changed = html.replace(
        /(eyJ[\w-]+\.eyJ[\w-]+\.)([\w-]{16})/g,
        (_whole, head: string, start: string) => {
          count += 1;
          return head + [...start].reverse().join("");
        },
      );
      await cache.put("/app", new Response(changed, { headers: response.headers }));
      return count;
    }, SHELL);
    expect(spoiled).toBeGreaterThan(0);

    await watchFor(context, "ログインを確かめています");
    await openApp(page);
    await createNote(page, `開き直して ${unique()}`);
    await waitForSynced(page);
    expect(await page.evaluate(() => (window as { sawIt?: boolean }).sawIt ?? false)).toBe(false);
  });

  test("opened from the copy kept with the session ended, it goes to sign in, and back after", async ({
    page,
    context,
  }) => {
    await keptForAnAccount(page);
    // The session ends, its cookie gone: not signed out of, which would
    // let the shells go with the rest of the account's.
    await context.clearCookies();

    const response = await page.goto("/app?n=e2e");
    // Opened from the copy kept, not sent to sign in by the server...
    expect(new URL(response!.url()).pathname).toBe("/app");
    // ...but by the page, on hearing from it that no one is signed in.
    await expect(page).toHaveURL(/\/sign-in\?/);
    expect(new URL(page.url()).searchParams.get("next")).toBe("/app?n=e2e");
    // And the sign-in page lets the shells go, for whoever signs in next.
    await expect.poll(() => kept(page, SHELL, "/app")).toBeNull();
  });

  test("anyone signing in lets go of the kept shells, the last account's", async ({ page }) => {
    await keptForAnAccount(page);
    await page.evaluate(() =>
      fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "someone-else@memoca.test", password: "not theirs" }),
      }),
    );
    await expect.poll(() => kept(page, SHELL, "/app")).toBeNull();
  });

  test("a page of the version before still loads its parts once the next has started", async ({
    page,
  }) => {
    await page.goto("/");
    await workerInCharge(page);
    const address = `/_next/static/chunks/e2e-earlier-${unique()}.js`;
    const body = "/* the version before's */";
    // A part of the app only the version before had, where it left it.
    await page.evaluate(
      async ([path, text]) => {
        const name = (await caches.keys()).find((each) => each.includes("precache"))!;
        await (await caches.open(name)).put(
          path,
          new Response(text, { headers: { "Content-Type": "text/javascript" } }),
        );
      },
      [address, body],
    );

    await newVersion(page, "after");
    const served = await page.evaluate(async (path) => {
      const response = await fetch(path);
      return { status: response.status, text: await response.text() };
    }, address);
    expect(served).toEqual({ status: 200, text: body });
    // No longer in the precache, which holds this version's files only.
    const inPrecache = await page.evaluate(async (path) => {
      const name = (await caches.keys()).find((each) => each.includes("precache"))!;
      return (await (await caches.open(name)).match(path)) !== undefined;
    }, address);
    expect(inPrecache).toBe(false);
  });
});
