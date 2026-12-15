import { afterEach, describe, expect, test, vi } from "vitest";
import { createAuth } from "./auth";

/** One of better-auth's plugins as this deployment sets it up, if it does. */
const plugin = (id: string) =>
  createAuth({} as never).options.plugins?.find((found: { id: string }) => found.id === id) as
    { options?: unknown } | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
});

test("an account is deleted only by the app (users.deleteAccount), never by Better Auth's /delete-user", () => {
  // That one took the sign-in alone, leaving the notes, files and the app's row behind for good.
  expect(createAuth({} as never).options.user?.deleteUser?.enabled).not.toBe(true);
});

describe("signing the desktop shell in", () => {
  test("is off unless the deployment turns it on", () => {
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "");
    expect(plugin("memoca-desktop-sign-in")).toBeUndefined();
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "1");
    expect(plugin("memoca-desktop-sign-in")).toBeUndefined();
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "true");
    expect(plugin("memoca-desktop-sign-in")).toBeDefined();
  });

  test("hands the browser's own session to nobody: the one-time token plugin is gone", () => {
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "true");
    expect(plugin("one-time-token")).toBeUndefined();
  });
});

describe("renewing a session", () => {
  /**
   * Better Auth as this deployment sets its sessions up, on a store of its
   * own, with every session due for renewal a moment after it is made.
   */
  async function signedIn() {
    const { betterAuth } = await import("better-auth/minimal");
    const { memoryAdapter } = await import("better-auth/adapters/memory");
    const store = { user: [], session: [], account: [], verification: [] } as Record<string, unknown[]>;
    const base = "http://localhost:3000";
    const auth = betterAuth({
      baseURL: base,
      secret: "a-secret-only-for-this-test-0123456789abcdef",
      database: memoryAdapter(store),
      emailAndPassword: { enabled: true, requireEmailVerification: false },
      session: { ...createAuth({} as never).options.session, expiresIn: 3600, updateAge: 1 },
      logger: { disabled: true },
    });
    const made = await auth.handler(
      new Request(`${base}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email: "someone@example.com", password: "password-1234", name: "someone" }),
      }),
    );
    const cookie = made.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    const expiry = () => (store.session[0] as { expiresAt: Date }).expiresAt.getTime();
    const ask = (path: string, init: RequestInit = {}) =>
      auth.handler(
        new Request(`${base}/api/auth${path}`, {
          ...init,
          headers: { cookie, origin: base, ...(init.body ? { "content-type": "application/json" } : {}) },
        }),
      );
    const sessionCookie = (response: Response) =>
      response.headers.getSetCookie().some((each) => each.startsWith("better-auth.session_token="));
    // Past updateAge: due for renewal.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    return { ask, expiry, sessionCookie };
  }

  test("is left to the page: a check made in a render, whose cookies go nowhere, renews nothing", async () => {
    const { ask, expiry, sessionCookie } = await signedIn();
    const before = expiry();
    // As the render's token request does, behind the same session middleware.
    const render = await ask("/list-sessions");
    expect(render.status).toBe(200);
    expect(expiry()).toBe(before);
    expect(sessionCookie(render)).toBe(false);

    // The page's own check is told it is due, and its renewal sets the cookie.
    const page = await ask("/get-session");
    expect(((await page.json()) as { needsRefresh?: boolean }).needsRefresh).toBe(true);
    const renewed = await ask("/get-session", { method: "POST", body: "{}" });
    expect(renewed.status).toBe(200);
    expect(expiry()).toBeGreaterThan(before);
    expect(sessionCookie(renewed)).toBe(true);
  });
});
