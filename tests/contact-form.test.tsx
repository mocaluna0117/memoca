import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("convex/react", () => ({ useMutation: () => h.send }));

import { ContactForm } from "@/components/contact/contact-form";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function render(accountEmail: string | null) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<ContactForm from="help" accountEmail={accountEmail} />));
}

beforeEach(() => {
  h.send.mockReset();
  h.send.mockResolvedValue(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** Types into a field as a person would (React reads the native setter). */
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const textarea = () => host.querySelector("textarea")!;
const emailField = () => host.querySelector<HTMLInputElement>('input[type="email"]');
const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;

describe("お問い合わせのフォーム", () => {
  test("signed in: answered at the account's address, sent with where it was opened from", async () => {
    await render("me@example.com");
    expect(emailField()).toBeNull();
    expect(host.textContent).toContain("me@example.com");
    expect(submit().disabled).toBe(true);
    await type(textarea(), "タブが切り替わりません");
    await act(async () => submit().click());
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ body: "タブが切り替わりません", from: "help" }),
    );
    expect(h.send.mock.calls[0]![0]).not.toHaveProperty("email");
    expect(h.send.mock.calls[0]![0]).not.toHaveProperty("website");
    expect(host.textContent).toContain("送りました");
  });

  test("signed out: an address asked for before it can be sent", async () => {
    await render(null);
    await type(textarea(), "ログインできません");
    expect(submit().disabled).toBe(true);
    await type(emailField()!, "someone@example.com");
    const relay = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", relay);
    try {
      await act(async () => submit().click());
    } finally {
      vi.unstubAllGlobals();
    }
    // Through the site, which tells Convex who sent it (app/api/inquiry).
    expect(h.send).not.toHaveBeenCalled();
    const [address, init] = relay.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).toBe("/api/inquiry");
    expect(JSON.parse(init.body as string)).toMatchObject({
      body: "ログインできません",
      email: "someone@example.com",
      from: "help",
    });
    expect(host.textContent).toContain("someone@example.com あてに");
  });

  test("signed out: what the site says is wrong is shown", async () => {
    await render(null);
    await type(textarea(), "ログインできません");
    await type(emailField()!, "someone@example.com");
    vi.stubGlobal("fetch", async () => Response.json({ code: "RATE_LIMITED", message: "続けて送られています。" }, { status: 400 }));
    try {
      await act(async () => submit().click());
    } finally {
      vi.unstubAllGlobals();
    }
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("続けて送られています。");
  });

  test("what the server says is wrong is shown, and what was written stays", async () => {
    h.send.mockRejectedValue(new ConvexError({ code: "RATE_LIMITED", message: "続けて送られています。" }));
    await render("me@example.com");
    await type(textarea(), "もう一度");
    await act(async () => submit().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("続けて送られています。");
    expect(textarea().value).toBe("もう一度");
  });

  test("too long: not sent, and said", async () => {
    await render("me@example.com");
    await type(textarea(), "あ".repeat(4001));
    expect(submit().disabled).toBe(true);
    expect(host.textContent).toContain("4001 / 4000");
  });
});
