// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const h = vi.hoisted(() => ({ direct: vi.fn() }));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = h.direct;
  },
}));

import { POST } from "@/app/api/inquiry/route";
import { inquirySender } from "@/lib/inquiry-relay";

const SENT = {
  body: "ログインできません",
  email: "someone@example.com",
  from: "help",
  userAgent: "ua",
  build: "b",
};

const ask = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new NextRequest("https://memoca.example/api/inquiry", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://memoca.example",
        "x-real-ip": "203.0.113.7",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

let relay: ReturnType<typeof vi.fn>;
beforeEach(() => {
  h.direct.mockReset().mockResolvedValue(null);
  relay = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", relay);
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://deployment.convex.cloud");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_SITE_URL", "https://deployment.convex.site");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the site's relay for inquiries sent signed out", () => {
  test("set up: passes it on with who sent it, a keyed hash, never the address itself", async () => {
    vi.stubEnv("INQUIRY_RELAY_SECRET", "secret");
    const response = await ask(SENT);
    expect(response.status).toBe(200);
    const [address, init] = relay.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).toBe("https://deployment.convex.site/inquiry");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    const passed = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(passed).toMatchObject(SENT);
    expect(passed.sender).toBe(await inquirySender("secret", "203.0.113.7"));
    expect(init.body).not.toContain("203.0.113.7");
    expect(h.direct).not.toHaveBeenCalled();
  });

  test("a sender cannot name themselves someone else", async () => {
    vi.stubEnv("INQUIRY_RELAY_SECRET", "secret");
    await ask({ ...SENT, sender: "someone-else" });
    const [, init] = relay.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).sender).toBe(
      await inquirySender("secret", "203.0.113.7"),
    );
  });

  test("what Convex says is wrong is passed back", async () => {
    vi.stubEnv("INQUIRY_RELAY_SECRET", "secret");
    relay.mockResolvedValueOnce(
      Response.json({ code: "RATE_LIMITED", message: "続けて" }, { status: 400 }),
    );
    const response = await ask(SENT);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "RATE_LIMITED", message: "続けて" });
    expect(h.direct).not.toHaveBeenCalled();
  });

  test("not set up, here or on Convex: sent as before, every signed-out sender together", async () => {
    expect((await ask(SENT)).status).toBe(200);
    expect(relay).not.toHaveBeenCalled();
    expect(h.direct).toHaveBeenCalledWith(expect.anything(), SENT);

    vi.stubEnv("INQUIRY_RELAY_SECRET", "secret");
    relay.mockResolvedValueOnce(Response.json({ code: "RELAY_UNCONFIGURED" }, { status: 503 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ask(SENT)).status).toBe(200);
    expect(h.direct).toHaveBeenCalledTimes(2);
  });

  test("only this site's own form: JSON, from this origin", async () => {
    expect((await ask(SENT, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await ask(SENT, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await ask("not json")).status).toBe(400);
    expect((await ask([SENT])).status).toBe(400);
    expect(relay).not.toHaveBeenCalled();
    expect(h.direct).not.toHaveBeenCalled();
  });
});
