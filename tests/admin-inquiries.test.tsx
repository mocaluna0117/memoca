import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  calls: [] as [string, unknown][],
}));
vi.mock("convex/react", () => ({
  useQuery: () => h.rows,
  useMutation: (ref: unknown) => async (args: unknown) => {
    h.calls.push([getFunctionName(ref as never), args]);
    return null;
  },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

import { AdminInquiries, replyLink } from "@/components/views/admin-inquiries";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  email: "someone@example.com",
  body: "タブが切り替わりません\n二回押すと切り替わります",
  from: "help",
  userAgent: "Mozilla/5.0 (Macintosh) MemocaShell/0.4.21 (macos)",
  build: "3b691d7b8f16",
  createdAt: Date.UTC(2026, 10, 30, 3, 0),
  readAt: null,
  signedIn: true,
  ...more,
});

let host: HTMLDivElement;
let root: Root;
async function render() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<AdminInquiries />));
}
const button = (text: string) => [...document.querySelectorAll("button")].find((each) => each.textContent?.trim() === text);

beforeEach(() => {
  h.calls = [];
  h.rows = [row("i1"), row("i2", { readAt: 1, signedIn: false, from: "top", email: "guest@example.com" })];
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the admin screen's お問い合わせ", () => {
  test("each with what came and from where, the unread counted, the address opening the mail app", async () => {
    await render();
    expect(host.textContent).toContain("お問い合わせ（未読 1 件）");
    expect(host.textContent).toContain("タブが切り替わりません");
    expect(host.textContent).toContain("ログイン中・使い方から");
    expect(host.textContent).toContain("ログインせずに・トップページから");
    expect(host.textContent).toContain("（版 3b691d7）");
    const mail = host.querySelector<HTMLAnchorElement>('a[href^="mailto:guest@example.com"]');
    expect(mail?.href).toContain("subject=");
  });

  test("marked read, or unread again; taken away only once asked", async () => {
    await render();
    await act(async () => button("既読にする")!.click());
    await act(async () => button("未読に戻す")!.click());
    expect(h.calls).toEqual([
      ["inquiries:setRead", { id: "i1", read: true }],
      ["inquiries:setRead", { id: "i2", read: false }],
    ]);
    await act(async () => button("削除")!.click());
    expect(h.calls).toHaveLength(2);
    await act(async () => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "削除")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(h.calls.at(-1)).toEqual(["inquiries:remove", { id: "i1" }]);
  });

  test("none yet: said so", async () => {
    h.rows = [];
    await render();
    expect(host.textContent).toContain("まだ届いていません");
  });
});

test("the reply link writes the address as an address only, an older inquiry's ? and & included", () => {
  expect(replyLink("guest@example.com")).toBe(
    `mailto:guest@example.com?subject=${encodeURIComponent("Memoca へのお問い合わせについて")}`,
  );
  const link = replyLink("support@help.example?bcc=attacker%40evil.example&body=x");
  const url = new URL(link);
  expect(url.searchParams.get("bcc")).toBeNull();
  expect(url.searchParams.get("body")).toBeNull();
  expect([...url.searchParams.keys()]).toEqual(["subject"]);
});
