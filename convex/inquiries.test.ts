import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { register as registerAuth } from "@convex-dev/better-auth/test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

// getUser only accepts tokens minted by this deployment (see sync.test.ts).
process.env.CONVEX_SITE_URL = "https://convex.test";

function setup() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  registerAuth(t);
  // The operator (lib/admin): admin_a's address, verified at its sign-in below.
  process.env.ADMIN_EMAILS = "admin_a@example.com";
  return t;
}

type T = ReturnType<typeof setup>;

async function person(t: T, name: string, role: "user" | "admin" = "user") {
  const email = `${name}@example.com`;
  // An admin's sign-in row too, its address verified: what lib/admin asks of one.
  const authId =
    role === "admin"
      ? await t.run(async (ctx) => {
          const now = Date.now();
          const auth = (await ctx.runMutation(components.betterAuth.adapter.create, {
            input: { model: "user", data: { name, email, emailVerified: true, createdAt: now, updatedAt: now } },
          })) as { _id: string };
          return auth._id;
        })
      : name;
  const userId = await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId,
      email,
      role,
      quotaBytes: 10_000_000,
      usedBytes: 0,
      reservedBytes: 0,
      settings: { theme: "system", trashRetentionDays: 30, autoLockMinutes: 5, prefetchBodies: true },
      createdAt: Date.now(),
    }),
  );
  return { as: t.withIdentity({ subject: authId }), userId };
}

const sent = (body: string, more: Partial<{ email: string; website: string }> = {}) => ({
  body,
  from: "settings" as const,
  userAgent: "Mozilla/5.0 (Macintosh) MemocaShell/0.4.21 (macos)",
  build: "abc123",
  ...more,
});

describe("お問い合わせ", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("sent signed in: kept with the account's address, read by an admin, marked read and taken away", async () => {
    const t = setup();
    const { as } = await person(t, "user_a");
    const admin = await person(t, "admin_a", "admin");
    await as.mutation(api.inquiries.send, sent("  タブが切り替わりません  ", { email: "other@example.com" }));

    const [row] = await admin.as.query(api.inquiries.list, {});
    expect(row).toMatchObject({ email: "user_a@example.com", body: "タブが切り替わりません", from: "settings", signedIn: true, readAt: null });
    expect(await admin.as.query(api.inquiries.unreadCount, {})).toBe(1);

    await admin.as.mutation(api.inquiries.setRead, { id: row!.id, read: true });
    expect(await admin.as.query(api.inquiries.unreadCount, {})).toBe(0);
    await admin.as.mutation(api.inquiries.remove, { id: row!.id });
    expect(await admin.as.query(api.inquiries.list, {})).toEqual([]);
  });

  test("sent signed out: an address to answer at is asked for, and kept", async () => {
    const t = setup();
    const admin = await person(t, "admin_a", "admin");
    await expect(t.mutation(api.inquiries.send, sent("ログインできません"))).rejects.toThrow(/メールアドレス/);
    await expect(t.mutation(api.inquiries.send, sent("ログインできません", { email: "not an address" }))).rejects.toThrow(
      /メールアドレス/,
    );
    // Nothing a mailto: link would read as more than the address.
    for (const email of [
      "a@example.com?bcc=x%40evil.example",
      "a@example.com&body=hi",
      "a%40b@example.com",
      "a@exa mple.com",
      "a@example",
    ]) {
      await expect(t.mutation(api.inquiries.send, sent("ログインできません", { email }))).rejects.toThrow(
        /メールアドレス/,
      );
    }
    await t.mutation(api.inquiries.send, sent("ログインできません", { email: " some.one+memo@mail.example.co.jp " }));
    await t.mutation(api.inquiries.send, sent("ログインできません", { email: " someone@example.com " }));
    const [row, earlier] = await admin.as.query(api.inquiries.list, {});
    expect(row).toMatchObject({ email: "someone@example.com", signedIn: false });
    expect(earlier).toMatchObject({ email: "some.one+memo@mail.example.co.jp" });
  });

  test("empty, too long, or a bot's (the hidden field filled in): none kept", async () => {
    const t = setup();
    const { as } = await person(t, "user_a");
    const admin = await person(t, "admin_a", "admin");
    await expect(as.mutation(api.inquiries.send, sent("   "))).rejects.toThrow(/入力/);
    await expect(as.mutation(api.inquiries.send, sent("あ".repeat(4001)))).rejects.toThrow(/4000/);
    await t.mutation(api.inquiries.send, sent("buy now", { email: "bot@example.com", website: "https://spam.example" }));
    expect(await admin.as.query(api.inquiries.list, {})).toEqual([]);
  });

  test("three in a row from one account, then a pause asked for", async () => {
    const t = setup();
    const { as } = await person(t, "user_a");
    for (const n of [1, 2, 3]) await as.mutation(api.inquiries.send, sent(`${n} 通目`));
    await expect(as.mutation(api.inquiries.send, sent("4 通目"))).rejects.toThrow(/しばらくしてから/);
    // Another account is not held up by it.
    const other = await person(t, "user_b");
    await other.as.mutation(api.inquiries.send, sent("別の人"));
  });

  test("only admins read them, or mark them; anyone else is told none are waiting", async () => {
    const t = setup();
    const { as } = await person(t, "user_a");
    const admin = await person(t, "admin_a", "admin");
    await as.mutation(api.inquiries.send, sent("見えますか"));
    const [row] = await admin.as.query(api.inquiries.list, {});
    await expect(as.query(api.inquiries.list, {})).rejects.toThrow();
    await expect(as.mutation(api.inquiries.setRead, { id: row!.id, read: true })).rejects.toThrow();
    await expect(as.mutation(api.inquiries.remove, { id: row!.id })).rejects.toThrow();
    expect(await as.query(api.inquiries.unreadCount, {})).toBe(0);
    expect(await t.query(api.inquiries.unreadCount, {})).toBe(0);
  });

  test("an admin's devices that take reminders are told, opening the admin screen", async () => {
    const t = setup();
    const { as, userId } = await person(t, "user_a");
    const admin = await person(t, "admin_a", "admin");
    const device = (owner: typeof userId, name: string) => ({
      userId: owner,
      endpoint: `https://push.example.com/${name}`,
      p256dh: "p",
      auth: "a",
      createdAt: Date.now(),
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("pushSubscriptions", device(admin.userId, "admin"));
      // Someone else's device is not told.
      await ctx.db.insert("pushSubscriptions", device(userId, "user"));
    });
    await as.mutation(api.inquiries.send, sent("通知は届きますか\n二行目"));
    const [row] = await admin.as.query(api.inquiries.list, {});

    const scheduled = await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const tell = scheduled.find((job) => job.name.includes("tellAdmins"));
    expect(tell?.args[0]).toEqual({ inquiryId: row!.id });

    await t.mutation(internal.inquiries.tellAdmins, { inquiryId: row!.id });
    const pushes = (await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((job) =>
      job.name.includes("push"),
    );
    expect(pushes).toHaveLength(1);
    const args = pushes[0]!.args[0] as { devices: { endpoint: string }[]; title: string; body: string; url: string };
    expect(args.devices.map((device) => device.endpoint)).toEqual(["https://push.example.com/admin"]);
    expect(args).toMatchObject({ title: "お問い合わせが届きました", body: "通知は届きますか 二行目", url: "/app/admin" });
  });
});
