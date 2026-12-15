import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const h = vi.hoisted(() => ({
  token: null as string | null,
  cookie: "better-auth.session_token=abc" as string | null,
  answer: null as Response | Error | null,
  asked: [] as { url: string; headers: Headers }[],
}));

vi.mock("@convex-dev/better-auth/nextjs", () => ({
  convexBetterAuthNextJs: () => ({ getToken: async () => h.token }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(h.cookie ? { cookie: h.cookie, "content-length": "0" } : {}),
}));
// React's cache keeps an answer for a render; here each call is asked afresh.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  cache: <T>(fn: T) => fn,
}));

vi.stubEnv("NEXT_PUBLIC_CONVEX_SITE_URL", "https://example.convex.site");
vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");

beforeEach(() => {
  h.token = null;
  h.cookie = "better-auth.session_token=abc";
  h.answer = null;
  h.asked = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    h.asked.push({ url, headers: new Headers(init.headers) });
    if (h.answer instanceof Error) throw h.answer;
    return h.answer!;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const { signedOut } = await import("@/lib/auth/server");

describe("whether no one is signed in, as a page is drawn", () => {
  test("a token had: signed in, and nothing more is asked", async () => {
    h.token = "jwt";
    expect(await signedOut()).toBe(false);
    expect(h.asked).toHaveLength(0);
  });

  test("the server says there is no session: signed out", async () => {
    for (const status of [401, 403]) {
      h.answer = new Response(null, { status });
      expect(await signedOut()).toBe(true);
    }
    // Asked as the token is: the browser's cookies, for the Convex site.
    expect(h.asked[0]!.url).toBe("https://example.convex.site/api/auth/convex/token");
    expect(h.asked[0]!.headers.get("cookie")).toBe("better-auth.session_token=abc");
    expect(h.asked[0]!.headers.get("host")).toBe("example.convex.site");
    expect(h.asked[0]!.headers.has("content-length")).toBe(false);
  });

  test("no cookies at all: signed out, without asking", async () => {
    h.cookie = null;
    expect(await signedOut()).toBe(true);
    expect(h.asked).toHaveLength(0);
  });

  test("a server that fails, or does not answer, is no reason to sign in again", async () => {
    h.answer = new Response("busy", { status: 503 });
    expect(await signedOut()).toBe(false);
    h.answer = new Error("timed out");
    expect(await signedOut()).toBe(false);
    // Answering this time, with a token after all.
    h.answer = new Response(JSON.stringify({ token: "jwt" }), { status: 200 });
    expect(await signedOut()).toBe(false);
  });
});
