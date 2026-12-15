import { describe, expect, test } from "vitest";
import {
  changesAccount,
  isBuildFile,
  keepsAsShell,
  leftBehind,
  opensKeptFirst,
  sessionVerdict,
} from "@/lib/pwa/shells";

const at = (path: string) => new URL(path, "https://memoca.test");

describe("a kept shell opened before the server is heard from", () => {
  test("only when the worker's own build made it", () => {
    expect(opensKeptFirst("abc123", "abc123")).toBe(true);
    // An earlier version's, whose files this worker no longer has, or a later
    // one's the server already had: as before, from the server.
    expect(opensKeptFirst("old456", "abc123")).toBe(false);
    // Kept before builds were said, or by hand: never.
    expect(opensKeptFirst(null, "abc123")).toBe(false);
  });
});

describe("what the server sends, kept as a shell", () => {
  test("the page itself", () => {
    expect(keepsAsShell({ ok: true, redirected: false }, false)).toBe(true);
  });

  test("not a redirect to sign in, whether followed already or left to the browser", () => {
    expect(keepsAsShell({ ok: true, redirected: true }, false)).toBe(false);
    // A redirect handed to the browser to follow: status 0, not ok.
    expect(keepsAsShell({ ok: false, redirected: false }, false)).toBe(false);
  });

  test("nor a page loaded with what a share sheet sent", () => {
    expect(keepsAsShell({ ok: true, redirected: false }, true)).toBe(false);
  });
});

describe("requests on the way to someone signing in or out", () => {
  test("the sign-in page, the desktop shell's pages, and better-auth's own", () => {
    for (const path of [
      "/sign-in",
      "/sign-in?next=%2Fquick",
      "/desktop/sign-in",
      "/desktop/complete?code=x",
      "/api/auth/sign-in/social",
      "/api/auth/sign-in/email",
      "/api/auth/sign-up/email",
      "/api/auth/sign-out",
      "/api/auth/callback/google?code=x",
      "/api/auth/desktop/exchange",
    ]) {
      expect(changesAccount(at(path)), path).toBe(true);
    }
  });

  test("not the app, nor asking who is signed in or for a token", () => {
    for (const path of [
      "/",
      "/app",
      "/quick",
      "/app/settings",
      "/sign-in-help",
      "/api/auth/get-session",
      "/api/auth/convex/token",
      "/api/auth/desktop/code",
      "/api/auth/sign-inx",
    ]) {
      expect(changesAccount(at(path)), path).toBe(false);
    }
  });
});

describe("the version before's files, put aside as a new one starts", () => {
  const listed = new Set([
    "https://memoca.test/_next/static/chunks/new-1.js",
    "https://memoca.test/offline?__WB_REVISION__=2",
  ]);

  test("its scripts and styles the new version no longer lists, by the address asked for", () => {
    expect(
      leftBehind(
        [
          "https://memoca.test/_next/static/chunks/new-1.js",
          "https://memoca.test/_next/static/chunks/old-1.js",
          "https://memoca.test/_next/static/css/old-2.css?__WB_REVISION__=7",
        ],
        listed,
      ),
    ).toEqual([
      {
        key: "https://memoca.test/_next/static/chunks/old-1.js",
        address: "https://memoca.test/_next/static/chunks/old-1.js",
      },
      {
        key: "https://memoca.test/_next/static/css/old-2.css?__WB_REVISION__=7",
        address: "https://memoca.test/_next/static/css/old-2.css",
      },
    ]);
  });

  test("not its pages, icons or images, which a page of it does not load by a name of its own", () => {
    expect(
      leftBehind(
        [
          "https://memoca.test/offline?__WB_REVISION__=1",
          "https://memoca.test/icons/icon-192.png?__WB_REVISION__=1",
          "https://memoca.test/_next/static/media/old.png",
        ],
        listed,
      ),
    ).toEqual([]);
  });

  test("a build's scripts and styles are Next's static ones only", () => {
    expect(isBuildFile(at("/_next/static/chunks/a.js"))).toBe(true);
    expect(isBuildFile(at("/_next/static/chunks/a.css"))).toBe(true);
    expect(isBuildFile(at("/_next/static/media/a.woff2"))).toBe(false);
    expect(isBuildFile(at("/pdfjs/5/pdf.worker.js"))).toBe(false);
  });
});

describe("the first answer to who is signed in, for a page maybe opened from a kept shell", () => {
  const someone = (id: string) => ({ session: { id: "s" }, user: { id } });

  test("no one, when the server says so", () => {
    expect(sessionVerdict({ data: null, error: null }, "u1")).toBe("signedOut");
  });

  test("nothing to go by, when it did not answer, whatever is known from before", () => {
    expect(sessionVerdict({ data: null, error: { status: 500 } }, "u1")).toBe("unknown");
    expect(sessionVerdict({ data: someone("u1"), error: new TypeError("offline") }, "u1")).toBe(
      "unknown",
    );
    // A captive portal's page in place of the answer.
    expect(sessionVerdict({ data: "<html>Wi-Fi</html>", error: null }, "u1")).toBe("unknown");
  });

  test("the account the page was made for, or someone else", () => {
    expect(sessionVerdict({ data: someone("u1"), error: null }, "u1")).toBe("ours");
    expect(sessionVerdict({ data: someone("u2"), error: null }, "u1")).toBe("someoneElse");
    // A page that does not say whom it was made for.
    expect(sessionVerdict({ data: someone("u2"), error: null }, null)).toBe("ours");
  });
});
