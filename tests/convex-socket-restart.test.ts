import { BaseConvexClient } from "convex/browser";
import { afterEach, describe, expect, test } from "vitest";

/**
 * The Convex client's own WebSocket handling, with the socket faked: what
 * the app's sign-in (components/providers/convex-auth) leans on. The server
 * refused the token a socket opened with (as after the Mac sleeps, its token
 * running out meanwhile): Convex stops the socket and asks for a new token.
 * Handed a new way of fetching one meanwhile (setAuth, as the app does when
 * the page comes back in view, the network back, or the sync finds the
 * device no one to the server), the socket stayed stopped for good: no
 * queries, and every mutation waiting forever (patches/convex@1.46.0.patch).
 */

/** Every socket the client has opened, in order. */
let sockets: FakeSocket[] = [];

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: { type: string; [key: string]: unknown }[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.({});
  }
  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** A JWT the client can read the times of. */
function jwt(name: string): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part({ sub: name, iat: now, exp: now + 900 })}.sig`;
}

/** A token the test hands over when it chooses. */
function later() {
  let give!: (token: string | null) => void;
  const promise = new Promise<string | null>((resolve) => (give = resolve));
  return { promise, give };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let client: BaseConvexClient | null = null;

afterEach(() => {
  // Not waited for: closing waits on a socket that, faked, may never say it closed.
  void client?.close();
  client = null;
  sockets = [];
});

function makeClient() {
  client = new BaseConvexClient("https://happy-otter-123.convex.cloud", () => {}, {
    webSocketConstructor: FakeSocket as unknown as typeof WebSocket,
    unsavedChangesWarning: false,
  });
  return client;
}

describe("the Convex client's socket, its token refused", () => {
  test("a new token had: opened again", async () => {
    const convex = makeClient();
    const forced = later();
    convex.setAuth(async (args) => (args?.forceRefreshToken ? forced.promise : jwt("old")), () => {});
    await settle();
    sockets[0]!.open();
    await settle();
    const authenticate = sockets[0]!.sent.find((message) => message.type === "Authenticate")!;
    sockets[0]!.receive({
      type: "AuthError",
      error: "token expired",
      baseVersion: authenticate.baseVersion,
      authUpdateAttempted: true,
    });
    await settle();
    expect(sockets[0]!.readyState).toBe(FakeSocket.CLOSED);
    forced.give(jwt("forced"));
    await settle();
    expect(sockets).toHaveLength(2);
  });

  test("handed a new way of fetching a token while it asks for a new one: opened again", async () => {
    const convex = makeClient();
    const noop = () => {};
    // The token kept is handed over at once; a new one, asked for, comes when the test says.
    const forced = later();
    convex.setAuth(async (args) => (args?.forceRefreshToken ? forced.promise : jwt("old")), noop);
    await settle();
    const first = sockets[0]!;
    first.open();
    await settle();
    const authenticate = first.sent.find((message) => message.type === "Authenticate");
    expect(authenticate).toBeDefined();

    // The server refuses the token the socket opened with: the socket is
    // stopped, and a new token asked for.
    first.receive({
      type: "AuthError",
      error: "token expired",
      baseVersion: authenticate!.baseVersion,
      authUpdateAttempted: true,
    });
    await settle();
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    const opened = sockets.length;

    // Meanwhile the app hands Convex a new way of fetching a token.
    convex.setAuth(async () => jwt("new"), noop);
    await settle();
    forced.give(jwt("forced"));
    await settle();
    await settle();

    // Opened again, signed in with the token had last.
    expect(sockets.length).toBeGreaterThan(opened);
    const next = sockets.at(-1)!;
    next.open();
    await settle();
    expect(next.sent.map((message) => message.type)).toContain("Connect");
    expect(convex.connectionState().isWebSocketConnected).toBe(true);
  });

  test("the same, the new way's token coming after the one asked for before it: opened again, with the newer token", async () => {
    const convex = makeClient();
    const noop = () => {};
    const forced = later();
    convex.setAuth(async (args) => (args?.forceRefreshToken ? forced.promise : jwt("old")), noop);
    await settle();
    const first = sockets[0]!;
    first.open();
    await settle();
    const authenticate = first.sent.find((message) => message.type === "Authenticate")!;
    first.receive({
      type: "AuthError",
      error: "token expired",
      baseVersion: authenticate.baseVersion,
      authUpdateAttempted: true,
    });
    await settle();
    const opened = sockets.length;

    const newer = later();
    convex.setAuth(() => newer.promise, noop);
    await settle();
    forced.give(jwt("forced"));
    await settle();
    // Not before the newer token is had: the socket would sign in with none.
    expect(sockets.length).toBe(opened);
    newer.give(jwt("new"));
    await settle();

    expect(sockets.length).toBeGreaterThan(opened);
    const next = sockets.at(-1)!;
    next.open();
    await settle();
    const signIn = next.sent.find((message) => message.type === "Authenticate");
    expect(JSON.stringify(signIn)).toContain(jwt("new").split(".")[1]!.slice(0, 20));
  });

  test("the new way handing back the token just refused, as the app's does when not asked for a new one: refused once more, then signed in with a new one, and settled", async () => {
    const convex = makeClient();
    const noop = () => {};
    const forced = later();
    convex.setAuth(async (args) => (args?.forceRefreshToken ? forced.promise : jwt("old")), noop);
    await settle();
    sockets[0]!.open();
    await settle();
    const refuse = (socket: FakeSocket) => {
      const authenticate = socket.sent.findLast((message) => message.type === "Authenticate")!;
      socket.receive({
        type: "AuthError",
        error: "token expired",
        baseVersion: authenticate.baseVersion,
        authUpdateAttempted: true,
      });
    };
    refuse(sockets[0]!);
    await settle();

    // The app's hook: the last token had (the one refused) when Convex does
    // not ask for a new one, a new one when it does.
    let asked = 0;
    convex.setAuth(async (args) => {
      if (!args?.forceRefreshToken) return jwt("old");
      asked += 1;
      return jwt(`fresh-${asked}`);
    }, noop);
    await settle();
    forced.give(jwt("forced"));
    await settle();

    // Opened again with the token refused: refused once more.
    const second = sockets.at(-1)!;
    expect(sockets).toHaveLength(2);
    second.open();
    await settle();
    expect(JSON.stringify(second.sent.findLast((m) => m.type === "Authenticate"))).toContain(
      jwt("old").split(".")[1]!.slice(0, 20),
    );
    refuse(second);
    await settle();
    await settle();

    // Then once more, with a new token, and no further.
    expect(asked).toBe(1);
    expect(sockets).toHaveLength(3);
    const third = sockets[2]!;
    third.open();
    await settle();
    expect(JSON.stringify(third.sent.findLast((m) => m.type === "Authenticate"))).toContain(
      jwt("fresh-1").split(".")[1]!.slice(0, 20),
    );
    await settle();
    expect(sockets).toHaveLength(3);
    expect(convex.connectionState().isWebSocketConnected).toBe(true);
  });
});
