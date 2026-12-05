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
import { inquirySender, senderAddress, senderPlace } from "@/lib/inquiry-relay";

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

describe("where a sender is, as counted", () => {
  test("an IPv4 address as it is", () => {
    expect(senderPlace("203.0.113.7")).toBe("203.0.113.7");
    expect(senderPlace("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  test("an IPv6 address by its /64: one connection's addresses are one sender", () => {
    const one = senderPlace("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    expect(one).toBe("2001:db8:1:2::/64");
    expect(senderPlace("2001:db8:1:2::1")).toBe(one);
    expect(senderPlace("2001:0DB8:0001:0002:ffff::9")).toBe(one);
    expect(senderPlace("[2001:db8:1:2::5%en0]")).toBe(one);
    expect(senderPlace("2001:db8:1:3::1")).not.toBe(one);
    expect(senderPlace("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });

  test("read from what Vercel wrote", () => {
    expect(senderAddress(new Headers({ "x-real-ip": "2001:db8:1:2::77" }))).toBe(
      "2001:db8:1:2::/64",
    );
    expect(senderAddress(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe(
      "203.0.113.9",
    );
    expect(senderAddress(new Headers())).toBe("");
  });
});
