import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Answer = { data: unknown; error: unknown; isPending: boolean };

const h = vi.hoisted(() => ({
  answer: { data: null, error: null, isPending: true } as Answer,
  flushAll: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth/client", () => ({ useSession: () => h.answer }));
vi.mock("@/lib/sync/docs", () => ({ flushAll: h.flushAll }));

import { SessionCheck } from "@/components/shell/session-check";
import { SHELL_CACHE } from "@/lib/db/caches";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const someone = (id: string) => ({ session: { id: "s" }, user: { id } });

let root: Root;
let host: HTMLDivElement;
let replace: ReturnType<typeof vi.fn>;
let reload: ReturnType<typeof vi.fn>;
let deleted: string[];

/** The page at `address`, made for `signedInAs`, as the session answers `answer`. */
async function render(answer: Answer, signedInAs: string | null = "u1") {
  h.answer = answer;
  await act(async () => root.render(<SessionCheck signedInAs={signedInAs} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  replace = vi.fn();
  reload = vi.fn();
  vi.stubGlobal("location", {
    ...window.location,
    pathname: "/quick",
    search: "?window=1",
    replace,
    reload,
  });
  deleted = [];
  vi.stubGlobal("caches", {
    delete: async (name: string) => {
      deleted.push(name);
      return true;
    },
  });
  sessionStorage.clear();
  h.flushAll.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the page settling who is signed in, as the server did before sending it", () => {
  test("signed out, it goes to sign in, and back here after, once what was typed is stored", async () => {
    await render({ data: null, error: null, isPending: true });
    expect(replace).not.toHaveBeenCalled();

    await render({ data: null, error: null, isPending: false });
    expect(h.flushAll).toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith(
      `/sign-in?${new URLSearchParams({ next: "/quick?window=1" })}`,
    );
  });

  test("with no answer from the server, it stays: offline, or the server down", async () => {
    await render({ data: null, error: { status: 502 }, isPending: false });
    expect(replace).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  test("signed in as the page's account, it stays", async () => {
    await render({ data: someone("u1"), error: null, isPending: false });
    expect(replace).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  test("only the first answer counts: a session lapsing later is the sync's to tell", async () => {
    await render({ data: someone("u1"), error: null, isPending: false });
    await render({ data: null, error: null, isPending: false });
    expect(replace).not.toHaveBeenCalled();
  });

  test("someone else signed in, it lets the kept shells go and loads again, from the server", async () => {
    await render({ data: someone("u2"), error: null, isPending: false });
    expect(deleted).toEqual([SHELL_CACHE]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("and not again within a minute, should the page come back made for the wrong account", async () => {
    sessionStorage.setItem("memoca:reloaded-for-session", String(Date.now() - 5_000));
    await render({ data: someone("u2"), error: null, isPending: false });
    expect(reload).not.toHaveBeenCalled();
  });
});
