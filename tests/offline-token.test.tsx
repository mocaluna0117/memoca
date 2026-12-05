import type { ReactElement, ReactNode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { ACCOUNTLESS } from "@/lib/auth/next";

/*
 * The service worker keeps /offline for whoever uses the browser next: a
 * sign-out does not take it away. So it is drawn without the account's
 * token, which the root layout gives every other page.
 */

const asked = vi.hoisted(() => ({ headers: new Headers() }));
const getToken = vi.hoisted(() => vi.fn(async () => "the.account.token"));

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "geist" }),
  Geist_Mono: () => ({ variable: "geist-mono" }),
}));
vi.mock("next/headers", () => ({ headers: async () => asked.headers }));
vi.mock("@/lib/auth/server", () => ({ getToken }));
vi.mock("@/components/providers/app-providers", () => ({
  AppProviders: function AppProviders(props: { children: ReactNode }) {
    return props.children;
  },
}));

function* walk(node: ReactNode): Generator<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const each of node) yield* walk(each);
    return;
  }
  if (node && typeof node === "object" && "props" in node) {
    const element = node as ReactElement<Record<string, unknown>>;
    yield element;
    yield* walk(element.props.children as ReactNode);
  }
}

async function tokenGiven(): Promise<unknown> {
  const { default: RootLayout } = await import("@/app/layout");
  const tree = await RootLayout({ children: null, params: Promise.resolve({}) } as never);
  const providers = [...walk(tree)].find(
    (element) => typeof element.type === "function" && element.type.name === "AppProviders",
  );
  return providers!.props.initialToken;
}

beforeEach(() => getToken.mockClear());

test("a page marked as kept for anyone (/offline) is drawn without the token", async () => {
  asked.headers = new Headers({ [ACCOUNTLESS]: "1" });
  expect(await tokenGiven()).toBeNull();
  expect(getToken).not.toHaveBeenCalled();
});

test("any other page has it", async () => {
  asked.headers = new Headers();
  expect(await tokenGiven()).toBe("the.account.token");
});
