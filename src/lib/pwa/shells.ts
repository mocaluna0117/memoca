/**
 * What the service worker (src/app/sw.ts) decides about the pages it keeps
 * one copy each of, /app and /quick (the shells), and about the files of the
 * version before its own: apart from the worker, to be tested.
 */

/**
 * The response header naming the build of the site a page was made by
 * (src/proxy.ts), kept with the page as the worker keeps it.
 */
export const BUILD_HEADER = "x-memoca-build";

/**
 * Whether a kept shell is opened at once, before the server is heard from:
 * only one made by the worker's own build, whose files are all in the
 * worker's precache. One of another build, an earlier version's or one the
 * server already had when this worker fetched it, waits for the server as
 * every shell did before, so that the page and its files are of one version.
 */
export function opensKeptFirst(keptBuild: string | null, workerBuild: string): boolean {
  return keptBuild !== null && keptBuild === workerBuild;
}

/**
 * Whether what the server sent may be kept as a shell: the page itself, not a
 * redirect to sign in, whether left for the browser to follow (status 0) or
 * followed already, nor a page loaded with what a share sheet sent.
 */
export function keepsAsShell(
  response: Pick<Response, "ok" | "redirected">,
  holdsShare: boolean,
): boolean {
  return response.ok && !response.redirected && !holdsShare;
}

/** The sign-in and sign-out endpoints of better-auth, and the desktop shell's exchange. */
const ACCOUNT_CHANGES = /^\/api\/auth\/(sign-in|sign-up|sign-out|callback|desktop\/exchange)(\/|$)/;

/**
 * A request on the way to someone signing in or out: the sign-in page, the
 * desktop shell's pages, and better-auth's own. The kept shells hold the last
 * account's token and who it was (signedInAs), which would open another
 * account's app on that one's data: they are let go at any of these.
 */
export function changesAccount(url: URL): boolean {
  const path = url.pathname;
  return path === "/sign-in" || path.startsWith("/desktop/") || ACCOUNT_CHANGES.test(path);
}

/** Where the precache marks an entry's version, in its key (Serwist's own). */
const REVISION = "__WB_REVISION__";

/**
 * Of what the precache holds (its keys), the scripts and styles a new version
 * no longer lists (`listed`): the version before's own, which a page of it
 * still running asks for as it goes, a part of the app loaded when first
 * needed. Each with the address the page asks for it by.
 */
export function leftBehind(
  cached: readonly string[],
  listed: ReadonlySet<string>,
): { key: string; address: string }[] {
  const found: { key: string; address: string }[] = [];
  for (const key of cached) {
    if (listed.has(key)) continue;
    const url = new URL(key);
    if (!isBuildFile(url)) continue;
    url.searchParams.delete(REVISION);
    found.push({ key, address: url.href });
  }
  return found;
}

/** A script or a style of a build, under a name of its own (Next's static files). */
export function isBuildFile(url: URL): boolean {
  return url.pathname.startsWith("/_next/static/") && /\.(?:js|css)$/.test(url.pathname);
}

/** What the server's account answer says of the page, once heard (see sessionVerdict). */
export type SessionVerdict = "ours" | "signedOut" | "someoneElse" | "unknown";

/**
 * What the first answer to "who is signed in" (better-auth's useSession)
 * means for a page that may have been opened from a kept shell, before the
 * server was asked:
 * - signedOut: the server answered, and no one is (a failure to answer, or a
 *   page in place of the answer as a captive portal sends, says nothing of
 *   the kind);
 * - someoneElse: someone other than the account the page was made for;
 * - ours: the one it was made for (or it does not say whom);
 * - unknown: no answer to go by.
 */
export function sessionVerdict(
  answer: { data: unknown; error: unknown },
  signedInAs: string | null,
): SessionVerdict {
  if (answer.error) return "unknown";
  if (answer.data === null) return "signedOut";
  const user = (answer.data as { user?: { id?: unknown } } | undefined)?.user;
  if (typeof user?.id !== "string") return "unknown";
  return signedInAs !== null && user.id !== signedInAs ? "someoneElse" : "ours";
}
