import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { beforeEach, describe, expect, test } from "vitest";
import { desktopSignIn as desktopSignInPage } from "../src/lib/auth/handoff";
import { forCallback } from "../src/lib/auth/next";
import { signInErrorURL } from "./lib/signInErrors";

const SITE = "http://localhost:3000";
const STATE = "A".repeat(43);
const CHALLENGE = "b".repeat(43);

let auth: ReturnType<typeof makeAuth>;

/** Google sign-in as convex/auth.ts sets it up, with no real Google behind it. */
function makeAuth() {
  return betterAuth({
    baseURL: SITE,
    secret: "a-test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter({}),
    socialProviders: { google: { clientId: "client", clientSecret: "secret" } },
    onAPIError: { errorURL: signInErrorURL(SITE) },
    // Better Auth leaves its origin check out under test; production has it.
    advanced: { disableOriginCheck: false },
  });
}

beforeEach(() => {
  auth = makeAuth();
});

/** A sign-in started from this site's page, as the sign-in card starts it. */
async function start(errorCallbackURL: string) {
  const response = await auth.handler(
    new Request(`${SITE}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE },
      body: JSON.stringify({ provider: "google", callbackURL: "/app", errorCallbackURL }),
    }),
  );
  const cookie = response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { response, cookie };
}

/** Back from Google's page, at the callback. */
const callback = (query: string, cookie = "") =>
  auth.handler(
    new Request(`${SITE}/api/auth/callback/google?${query}`, {
      headers: cookie ? { cookie } : {},
      redirect: "manual",
    }),
  );

describe("a Google sign-in that fails comes back to Memoca's own page, not Better Auth's", () => {
  for (const [page, from] of [
    ["the sign-in page", forCallback("/sign-in?next=%2Fapp%3Fn%3Dabc")],
    [
      "the desktop sign-in page",
      forCallback(desktopSignInPage({ state: STATE, challenge: CHALLENGE })),
    ],
  ] as const) {
    test(`turned down on Google's page: back to ${page}, which it started from`, async () => {
      const { response, cookie } = await start(from);
      expect(response.status).toBe(200);
      const { url } = (await response.json()) as { url: string };
      const google = new URL(url);
      expect(google.host).toBe("accounts.google.com");
      const state = google.searchParams.get("state")!;

      const back = await callback(
        `${new URLSearchParams({ state, error: "access_denied" })}`,
        cookie,
      );
      expect(back.status).toBe(302);
      expect(back.headers.get("location")).toBe(`${from}&error=access_denied`);
    });
  }

  test("its state no longer known: to the sign-in page", async () => {
    const back = await callback(`${new URLSearchParams({ error: "access_denied" })}`);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe(`${SITE}/sign-in?error=state_not_found`);
  });

  test("a place to come back to on another site is turned away, and the sign-in with it", async () => {
    const { response } = await start("https://example.com/sign-in");
    expect(response.status).toBe(403);
  });
});
