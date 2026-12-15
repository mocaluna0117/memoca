import { convexBetterAuthNextJs } from "@convex-dev/better-auth/nextjs";
import { headers } from "next/headers";
import { cache } from "react";

const convexSiteUrl = process.env.NEXT_PUBLIC_CONVEX_SITE_URL!;

export const {
  handler,
  preloadAuthQuery,
  isAuthenticated,
  getToken,
  fetchAuthQuery,
  fetchAuthMutation,
  fetchAuthAction,
} = convexBetterAuthNextJs({
  convexUrl: process.env.NEXT_PUBLIC_CONVEX_URL!,
  convexSiteUrl,
});

/** How long the server is waited on to say whether no one is signed in. */
const ASK_TIMEOUT_MS = 10_000;

/**
 * Whether no one is signed in, as the server says so outright: no session
 * (401, 403), or no cookies at all. `getToken` gives no token alike for
 * that and for a server that did not answer (busy, a 5xx, timed out),
 * and a page sent to sign in on that showed the sign-in card to someone
 * still signed in. Unsure, then: false, and the page is drawn without a
 * token; the page's own sign-in (components/providers/convex-auth) asks
 * for one again, and says so while it cannot have one.
 *
 * Asked only when no token came: one signed in costs nothing more.
 */
export const signedOut = cache(async (): Promise<boolean> => {
  if (await getToken()) return false;
  const asked = new Headers(await headers());
  if (!asked.get("cookie")) return true;
  // As the token is asked for (@convex-dev/better-auth getToken): the
  // browser's cookies, for the Convex site.
  asked.delete("content-length");
  asked.delete("transfer-encoding");
  asked.set("accept-encoding", "identity");
  asked.set("host", new URL(convexSiteUrl).host);
  try {
    const answer = await fetch(`${convexSiteUrl}/api/auth/convex/token`, {
      headers: asked,
      cache: "no-store",
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    return answer.status === 401 || answer.status === 403;
  } catch {
    return false;
  }
});
