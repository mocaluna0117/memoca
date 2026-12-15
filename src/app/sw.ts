/// <reference lib="esnext" />
/// <reference lib="webworker" />

import { defaultCache } from "@serwist/turbopack/worker";
import {
  CacheExpiration,
  CacheFirst,
  ExpirationPlugin,
  NetworkFirst,
  NetworkOnly,
  type PrecacheEntry,
  type RouteHandler,
  type RouteHandlerCallbackOptions,
  type RuntimeCaching,
  Serwist,
  type SerwistGlobalConfig,
  type SerwistPlugin,
} from "serwist";
import { PAGES_CACHE, PREVIOUS_BUILD_CACHE, SHELL_CACHE } from "@/lib/db/caches";
import {
  BUILD_HEADER,
  changesAccount,
  isBuildFile,
  keepsAsShell,
  leftBehind,
  opensKeptFirst,
} from "@/lib/pwa/shells";
import { MEDIA_CACHE, isOwnStorage } from "@/lib/media/media-cache";
import webpAsset from "@/lib/media/webp-asset.json";
import argonAsset from "@/lib/crypto/argon-asset.json";
import { version as pdfjsVersion } from "pdfjs-dist/package.json";
import { SHARED } from "@/lib/quick/text";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

/** The build this worker is of, written in by esbuild (serwist/[path]/route.ts). */
declare const MEMOCA_BUILD: string;
/** The app's Convex deployment, written in the same way: "" when the build had none. */
declare const MEMOCA_CONVEX_URL: string;

/** Pages served offline from a copy of their own, whatever their query string. */
const SHELLS = new Set(["/app", "/quick"]);

/**
 * How long a new version, as it starts, waits on the network for the shells
 * it fetches again: the open pages' requests wait for it to start meanwhile.
 */
const REFRESH_TIMEOUT_MS = 5_000;

/**
 * A page itself, not a file it is made of: loaded as one, or asked for by
 * CachePages (src/components/providers/cache-pages.tsx) once the app has
 * moved to it within itself, which the worker fetches as a request of its
 * own, on a message rather than a fetch. Next asks for a route's payload with an RSC
 * header.
 */
const isPage = (request: Request, event: ExtendableEvent) =>
  request.destination === "document" ||
  (!(event instanceof FetchEvent) && !request.headers.has("RSC"));

/** An address with what a share sheet sent, which Next writes into the page. */
const holdsShare = (url: URL) => SHARED.some((name) => url.searchParams.has(name));

/** The kept shells being let go, for someone signing in or out: what a shell is looked up after. */
let forgotten: Promise<unknown> = Promise.resolve();
/** How many times they have been: a page fetched before is not kept after. */
let forgetCount = 0;

/**
 * Lets go of the kept shells: they hold the last account's token and who it
 * was, and would open the app as that account, on its data, for whoever
 * signs in next (see changesAccount).
 */
function forgetShells(): Promise<unknown> {
  forgetCount += 1;
  forgotten = caches.delete(SHELL_CACHE).catch(() => false);
  return forgotten;
}

/**
 * The page the browser started fetching along with the navigation
 * (navigationPreload), so that a handler of our own does not have the server
 * render it a second time. Serwist's strategies take it by themselves.
 */
async function preloaded(event: ExtendableEvent): Promise<Response | undefined> {
  if (!(event instanceof FetchEvent)) return undefined;
  // Rejected when that fetch failed, and then fetched again, as Serwist does.
  return event.preloadResponse.catch(() => undefined);
}

/**
 * Keeps a page only as itself: not a redirect, whether handed to the browser
 * to follow (status 0) or followed already. Serwist's own rules keep both,
 * so a page opened signed out would be kept as the way to sign in, and
 * shown so offline.
 */
const pageItself: SerwistPlugin = {
  cacheWillUpdate: async ({ response }) => (response.ok && !response.redirected ? response : null),
};

/**
 * The service worker is what makes the app usable with no network at all.
 *
 * Without it the interface could still read its own IndexedDB, but a reload or
 * an in-app navigation would fail, because Next fetches the route payload from
 * the server. Caching the shell means the app opens from the home screen on a
 * plane and behaves normally.
 */
const serwist: Serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    {
      // Signing the desktop shell in: a page with a token in its address, or
      // on it, is kept nowhere on the device.
      matcher: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith("/desktop/"),
      handler: new NetworkOnly(),
    },
    {
      // Nor the sign-in page, whose address holds the one to come back to,
      // with what was shared into the quick note (/sign-in?next=/quick?text=...).
      matcher: ({ url, sameOrigin }) => sameOrigin && url.pathname === "/sign-in",
      handler: new NetworkOnly(),
    },
    {
      // The workspace (/app) and the quick note (/quick) keep their state in
      // the query string, so a reload of /app?n=... or /quick?window=1 must be
      // served by the one cached copy of each. Caching per full URL would miss
      // every address the device has not loaded before, which is exactly the
      // offline case. The copy comes from a load, and from the app moving to
      // one within itself: the quick note may only ever have been opened from
      // the bottom bar's ⚡ before a share arrives with no network. A redirect
      // (to sign in) is not a copy worth keeping, whether it comes as one (to
      // a load) or followed already (to the worker's own request); nor is a
      // page loaded with what was shared, which would stay on the device.
      //
      // A load is served the copy kept at once, when it is this version's own
      // (opensKeptFirst): the server, asked all the same (by the browser's
      // preload of the page), only replaces the copy for the next one. Every
      // load used to wait on it rendering the page for the account, half a
      // second and more, two when it had been asleep. What may have changed
      // meanwhile, the page finds out by itself (components/shell/
      // session-check.tsx): the session ended, or someone else's begun.
      matcher: ({ url, request, event, sameOrigin }) =>
        sameOrigin && SHELLS.has(url.pathname) && isPage(request, event),
      handler: {
        handle: async ({ request, url, event }) => {
          await forgotten;
          const cache = await caches.open(SHELL_CACHE);
          const shared = holdsShare(url);
          const asked = forgetCount;
          const keep = (response: Response) =>
            keepsAsShell(response, shared) && asked === forgetCount
              ? cache.put(url.pathname, response.clone())
              : Promise.resolve();
          const loaded = event instanceof FetchEvent && request.mode === "navigate" && !shared;
          const kept = loaded ? await cache.match(url.pathname) : undefined;
          const fresh = (async () => (await preloaded(event)) ?? (await fetch(request)))();
          if (kept && opensKeptFirst(kept.headers.get(BUILD_HEADER), MEMOCA_BUILD)) {
            event.waitUntil(fresh.then(keep).catch(() => undefined));
            return kept;
          }
          try {
            const response = await fresh;
            event.waitUntil(keep(response));
            return response;
          } catch (cause) {
            const cached = kept ?? (await cache.match(url.pathname));
            if (cached) return cached;
            // Never kept: the offline page, as for any other page. Serwist's
            // `fallbacks` reach only its own strategies, which this is not.
            if (request.destination === "document") {
              const offline = await serwist.matchPrecache("/offline");
              if (offline) return offline;
            }
            throw cause;
          }
        },
      },
    },
    {
      // The reading dictionary (11 MB), and kuromoji with it, kept nowhere:
      // downloaded each time reading search is turned on to work out the
      // readings of notes not read yet, into a worker's memory only (see
      // src/lib/search/yomi.ts). Past every cache, never precached.
      matcher: ({ url }) =>
        url.origin === self.location.origin && url.pathname.startsWith("/kuromoji/"),
      handler: { handle: ({ request }) => fetch(request) },
    },
    {
      // The fonts (src/app/layout.tsx), not precached: the looks' Japanese
      // ones are a hundred slices a weight, of which a page in that look
      // fetches the few its characters are in. Kept as fetched, for offline,
      // as many as a person's notes come to; their names change with them.
      matcher: ({ url }) =>
        url.origin === self.location.origin &&
        url.pathname.startsWith("/_next/static/media/") &&
        url.pathname.endsWith(".woff2"),
      handler: new CacheFirst({
        cacheName: "memoca-fonts",
        plugins: [new ExpirationPlugin({ maxEntries: 800, maxAgeSeconds: 365 * 24 * 60 * 60 })],
      }),
    },
    {
      // pdf.js's worker and what it reads (character maps, fonts), only for
      // notes with a PDF: cached on first use, under a path that changes
      // with each version, so a PDF seen once is seen again offline.
      matcher: ({ url }) =>
        url.origin === self.location.origin && url.pathname.startsWith("/pdfjs/"),
      handler: {
        handle: async ({ request, event }) => {
          const cache = await caches.open("memoca-pdfjs");
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok) event.waitUntil(cache.put(request, response.clone()));
          return response;
        },
      },
    },
    {
      // The vault's Argon2id worker: cached on first use (the vault opened
      // once with the network), under a path that changes with each version.
      // Not had, the page works the password out on its own thread.
      matcher: ({ url }) =>
        url.origin === self.location.origin && url.pathname.startsWith("/argon/"),
      handler: {
        handle: async ({ request, event }) => {
          const cache = await caches.open("memoca-argon");
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok) event.waitUntil(cache.put(request, response.clone()));
          return response;
        },
      },
    },
    {
      // The WebP encoder, only for browsers whose canvas cannot write WebP,
      // so not precached for everyone: cached on first use, under a path that
      // changes with each version.
      matcher: ({ url }) =>
        url.origin === self.location.origin && url.pathname.startsWith("/webp/"),
      handler: {
        handle: async ({ request, event }) => {
          const cache = await caches.open("memoca-webp");
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok) event.waitUntil(cache.put(request, response.clone()));
          return response;
        },
      },
    },
    {
      // Uploaded images and videos are immutable once stored, so the first
      // view is the only one that needs the network.
      // The app's own deployment's only (lib/media/media-cache isOwnStorage).
      matcher: ({ url }) => isOwnStorage(url, MEMOCA_CONVEX_URL),
      handler: {
        handle: async ({ request, event }) => {
          // Asked not to be kept, such as a note's body: straight through.
          if (request.cache === "no-store") return fetch(request);
          const cache = await caches.open(MEDIA_CACHE);
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok && request.method === "GET") {
            event.waitUntil(cache.put(request, response.clone()));
          }
          return response;
        },
      },
    },
    {
      // Every other page, loaded or moved to within the app: from the network
      // while there is one, as last kept when there is none, and only as
      // itself, like the shells. A strategy of Serwist's, it gets the offline
      // page for one never kept. The default rules would keep it too, in
      // "others", redirects included.
      matcher: ({ url, request, event, sameOrigin }) =>
        sameOrigin && !url.pathname.startsWith("/api/") && isPage(request, event),
      handler: new NetworkFirst({
        cacheName: PAGES_CACHE,
        plugins: [
          pageItself,
          new ExpirationPlugin({ maxEntries: 32, maxAgeSeconds: 24 * 60 * 60 }),
        ],
      }),
    },
    {
      // A script or style this version's precache does not list: one of the
      // version before, for a page of it still open, put aside as this one
      // started (keepPreviousBuild), or, while that is under way, still in
      // the precache; else as the default rules have it. Each name is of one
      // file's content only, so any copy found is the one asked for.
      matcher: ({ url, sameOrigin }) => sameOrigin && isBuildFile(url),
      handler: {
        handle: async (options) =>
          (await caches.match(options.request, { cacheName: PREVIOUS_BUILD_CACHE })) ??
          (await caches.match(options.request, { cacheName: serwist.precacheStrategy.cacheName })) ??
          byDefault(options),
      },
    },
    ...defaultCache,
  ],
  fallbacks: {
    entries: [
      {
        url: "/offline",
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
});

/** What the first of the default rules to take a request makes of it, as Serwist would pick it. */
function byDefault(options: RouteHandlerCallbackOptions): Promise<Response> {
  const { request, url, event } = options;
  const sameOrigin = url.origin === self.location.origin;
  const rule = defaultCache.find(({ matcher, method = "GET" }: RuntimeCaching) => {
    if (method !== request.method) return false;
    if (matcher instanceof RegExp) return matcher.test(url.href);
    if (typeof matcher === "string") return new URL(matcher, self.location.href).href === url.href;
    return Boolean(matcher({ url, request, event, sameOrigin }));
  });
  const handler: RouteHandler | undefined = rule?.handler;
  if (!handler) return fetch(request);
  return typeof handler === "function" ? handler(options) : handler.handle(options);
}

/**
 * Puts aside the version before's scripts and styles, which Serwist drops
 * from the precache as this version starts. A page of it still open, which
 * this version takes over as it starts, loads the parts of the app it needs
 * as it goes (a view, the editor) by their names, which the server no longer
 * has: and a page is of the version before for a while after each update,
 * when it opens from a shell kept before it. The version before that one's
 * are let go; the same version installed again keeps what is put aside.
 */
async function keepPreviousBuild(): Promise<void> {
  const precache = await caches.open(serwist.precacheStrategy.cacheName);
  const requests = await precache.keys();
  const listed = new Set(serwist.getUrlsToPrecacheKeys().values());
  const leaving = leftBehind(
    requests.map((request) => request.url),
    listed,
  );
  if (leaving.length === 0) return;
  await caches.delete(PREVIOUS_BUILD_CACHE);
  const previous = await caches.open(PREVIOUS_BUILD_CACHE);
  for (const { key, address } of leaving) {
    const response = await precache.match(key);
    if (response) await previous.put(address, response);
  }
}

// Someone signing in or out: the kept shells, the last account's, let go
// (changesAccount). Not answered here: the request goes on as it would.
// Before Serwist's own, as a listener after one that answers (respondWith)
// is not called at all: the sign-in page would never reach it.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && changesAccount(url)) event.waitUntil(forgetShells());
});

// Serwist's own listeners, but for its start, which drops the version
// before's files from the precache: put aside first (keepPreviousBuild).
self.addEventListener("install", serwist.handleInstall);
self.addEventListener("activate", (event) => {
  event.waitUntil(
    keepPreviousBuild()
      .catch(() => undefined)
      .then(() => serwist.handleActivate(event)),
  );
});
self.addEventListener("fetch", serwist.handleFetch);
self.addEventListener("message", serwist.handleCache);

/** A reminder as the server sends it (convex/push.ts). */
type Pushed = { title?: string; body?: string; tag?: string; url?: string };

// One of the Todo's reminders, sent by the server at its time: shown,
// always (a push the user is not shown is not allowed). Where it opens is
// one of this app's own pages only.
self.addEventListener("push", (event) => {
  let pushed: Pushed = {};
  try {
    pushed = (event.data?.json() ?? {}) as Pushed;
  } catch {
    pushed = { body: event.data?.text() };
  }
  const url = typeof pushed.url === "string" && pushed.url.startsWith("/") ? pushed.url : "/quick?todo=1";
  event.waitUntil(
    self.registration.showNotification(pushed.title || "memoca", {
      body: pushed.body ?? "",
      tag: pushed.tag,
      icon: "/icons/icon-192.png",
      data: { url },
    }),
  );
});

// A reminder touched: the Todo, in a window of the app already open if there
// is one (brought forward), or a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = (event.notification.data as { url?: string } | null)?.url ?? "/quick?todo=1";
  const url = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((each) => new URL(each.url).origin === self.location.origin);
      if (open) {
        const moved = await open.navigate(url).catch(() => null);
        await (moved ?? open).focus();
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});

// The browser renewed the subscription by itself: made again with the same
// key. The server is given it as the app opens next (lib/notify/push.ts).
self.addEventListener("pushsubscriptionchange", (event) => {
  const change = event as ExtendableEvent & { oldSubscription?: PushSubscription | null };
  const key = change.oldSubscription?.options.applicationServerKey;
  if (!key) return;
  change.waitUntil(
    self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).then(
      () => undefined,
      () => undefined,
    ),
  );
});

// A page taken over asks which build this is: news to it only if not its own.
self.addEventListener("message", (event) => {
  if ((event.data as { type?: string } | null)?.type === "BUILD") {
    event.ports[0]?.postMessage(MEMOCA_BUILD);
  }
});

// A new version drops the previous one's files from the precache, which a
// shell kept before it still loads: offline it would never start. Each shell
// kept is fetched again, as this version's: replaced by the page, let go if
// it is now a redirect to sign in, and left as it was with no network (or
// too slow a one), for the next load to replace.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const slow = new AbortController();
      const timer = setTimeout(() => slow.abort(), REFRESH_TIMEOUT_MS);
      await Promise.all(
        [...SHELLS].map(async (path) => {
          if (!(await cache.match(path))) return;
          try {
            const response = await fetch(path, { redirect: "manual", signal: slow.signal });
            if (response.ok) await cache.put(path, response);
            else if (response.type === "opaqueredirect") await cache.delete(path);
          } catch {
            // Kept as it was.
          }
        }),
      );
      clearTimeout(timer);
    })(),
  );
});

// Pages an earlier version kept in the default rules' "others" cache (the
// sign-in page, with what was shared into the quick note, among them) are no
// longer served from there, now that pages have a cache of their own: let go,
// with the addresses its expiration noted of them. What else lands there is
// little, and fetched again.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.delete("others"),
      new CacheExpiration("others", { maxEntries: 32 }).delete(),
    ]),
  );
});

// A WebP encoder of an earlier version, cached when it was used, is of no use
// to this one: about 300 KB let go.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open("memoca-webp");
      const current = `/webp/${webpAsset.version}/`;
      for (const request of await cache.keys()) {
        if (!new URL(request.url).pathname.startsWith(current)) await cache.delete(request);
      }
    })(),
  );
});

// The same for an Argon2id worker of an earlier version.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open("memoca-argon");
      const current = `/argon/${argonAsset.version}/`;
      for (const request of await cache.keys()) {
        if (!new URL(request.url).pathname.startsWith(current)) await cache.delete(request);
      }
    })(),
  );
});

// The same for pdf.js of an earlier version.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open("memoca-pdfjs");
      const current = `/pdfjs/${pdfjsVersion}/`;
      for (const request of await cache.keys()) {
        if (!new URL(request.url).pathname.startsWith(current)) await cache.delete(request);
      }
    })(),
  );
});
