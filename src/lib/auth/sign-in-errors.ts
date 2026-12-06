import { forCallback } from "@/lib/auth/next";

/*
 * A sign-in that fails comes back to the page it started from (its
 * errorCallbackURL), or to /sign-in when Better Auth no longer knows that
 * page (convex/lib/signInErrors.ts), with `?error=` a code. Only the fixed
 * words below are shown for it: the code is in the address, and anyone can
 * make a link with any code, or any words, in it.
 */

const START_AGAIN = "ログインの手続きが途中で切れました。もう一度ログインしてください。";

const SAID = new Map<string, string>([
  // Turned down on Google's page.
  ["access_denied", "Google でのログインが取り消されました。"],
  // Started too long ago, in another browser, or begun again elsewhere.
  ["state_not_found", START_AGAIN],
  ["state_mismatch", START_AGAIN],
  ["state_security_mismatch", START_AGAIN],
  ["please_restart_the_process", START_AGAIN],
  ["invalid_callback_request", START_AGAIN],
  ["no_code", START_AGAIN],
]);

const OTHERWISE = "ログインできませんでした。もう一度お試しください。";

/** What the sign-in page says of the error a sign-in came back with; null for none. */
export function signInError(code: string | string[] | undefined): string | null {
  if (typeof code !== "string" || code === "") return null;
  return SAID.get(code) ?? OTHERWISE;
}

/**
 * The page a sign-in starts from, to come back to should it fail, written as
 * Better Auth takes a callback: without the error it came back with before.
 */
export function errorReturn(location: { pathname: string; search: string }): string {
  const query = new URLSearchParams(location.search);
  query.delete("error");
  query.delete("error_description");
  const rest = query.toString();
  return forCallback(rest ? `${location.pathname}?${rest}` : location.pathname);
}
