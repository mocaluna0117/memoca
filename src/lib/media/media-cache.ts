/**
 * The service worker's cache of stored files (see `src/app/sw.ts`). It keeps
 * whatever it fetched, for good: a file fetched while it was plain stays
 * readable there after the note it belongs to is locked.
 */
export const MEDIA_CACHE = "memoca-media";

/**
 * Whether a request is for this app's own Convex deployment (its stored
 * files, at the .convex.cloud address, or its .convex.site one): what the
 * service worker keeps in that cache, and not what another deployment
 * serves. A build that was not told its deployment keeps any Convex one's,
 * as it did before.
 */
export function isOwnStorage(url: URL, convexUrl: string): boolean {
  if (!convexUrl) return /\.convex\.(cloud|site)$/.test(url.hostname);
  const cloud = new URL(convexUrl).origin;
  const site = cloud.replace(/\.convex\.cloud$/, ".convex.site");
  return url.origin === cloud || url.origin === site;
}

/**
 * Empties that cache. Everything in it is an immutable stored file, so the
 * cost is one download each the next time it is shown.
 */
export async function purgeMediaCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  await caches.delete(MEDIA_CACHE).catch(() => false);
}
