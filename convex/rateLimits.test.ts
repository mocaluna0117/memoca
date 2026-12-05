import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { LIMITS, spend } from "./lib/rateLimits";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const MINUTE = 60 * 1000;

// getUser only accepts tokens minted by this deployment (see sync.test.ts).
process.env.CONVEX_SITE_URL = "https://convex.test";

function setup() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  return t;
}
type T = ReturnType<typeof setup>;

async function signedIn(t: T, authId: string) {
  const userId: Id<"users"> = await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId,
      email: `${authId}@example.com`,
      role: "user",
      quotaBytes: 10_000_000,
      usedBytes: 0,
      reservedBytes: 0,
      settings: {
        theme: "system",
        trashRetentionDays: 30,
        autoLockMinutes: 5,
        prefetchBodies: true,
      },
      createdAt: Date.now(),
    }),
  );
  return { as: t.withIdentity({ subject: authId }), userId };
}

/** The error a call refused for the limit throws, as the client reads it. */
async function refusal(call: Promise<unknown>) {
  const error = (await call.then(
    () => {
      throw new Error("not refused");
    },
    (thrown: unknown) => thrown,
  )) as { data?: { code?: string; retryAfter?: number } };
  return error.data;
}

const reminder = (key: string) => ({
  key,
  at: Date.now() + 60 * MINUTE,
  title: "牛乳を買う",
  body: "期日 今日 18:00",
});

describe("how much one account may send in a while", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A whole Todo of reminders, the most one call takes: the account's limit at once. */
  const whole = () =>
    Array.from({ length: LIMITS.reminders.capacity }, (_, i) => reminder(`item-${i}:hourBefore`));

  test("past the limit a call is refused, with how long to wait, and writes nothing", async () => {
    const t = setup();
    const { as } = await signedIn(t, "authuser_a");
    expect(await as.mutation(api.reminders.replace, { reminders: whole() })).toEqual({ status: "ok" });
    const refused = await refusal(
      as.mutation(api.reminders.replace, { reminders: [reminder("new:hourBefore")] }),
    );
    expect(refused?.code).toBe("RATE_LIMITED");
    expect(refused?.retryAfter).toBeGreaterThan(0);
    const kept = await as.query(api.reminders.list, {});
    expect(kept).toHaveLength(LIMITS.reminders.capacity);
    expect(kept.some((row) => row.key === "new:hourBefore")).toBe(false);
  });

  test("reminders are counted by the rows written, not by the call", async () => {
    const t = setup();
    const { as } = await signedIn(t, "authuser_a");
    const all = whole();
    await as.mutation(api.reminders.replace, { reminders: all.slice(0, -10) });
    // The ones kept as they were are not written again: ten more fill the bucket, no more.
    expect(await as.mutation(api.reminders.replace, { reminders: all })).toEqual({ status: "ok" });
    expect((await refusal(as.mutation(api.reminders.replace, { reminders: all })))?.code).toBe(
      "RATE_LIMITED",
    );
  });

  test("another account is not held back by it", async () => {
    const t = setup();
    const a = await signedIn(t, "authuser_a");
    const b = await signedIn(t, "authuser_b");
    await a.as.mutation(api.reminders.replace, { reminders: whole() });
    expect((await refusal(a.as.mutation(api.reminders.replace, { reminders: [] })))?.code).toBe(
      "RATE_LIMITED",
    );
    expect(await b.as.mutation(api.reminders.replace, { reminders: whole() })).toEqual({
      status: "ok",
    });
  });

  test("goes through again once the wait has passed", async () => {
    const t = setup();
    const { as } = await signedIn(t, "authuser_a");
    await as.mutation(api.reminders.replace, { reminders: whole() });
    const refused = await refusal(as.mutation(api.reminders.replace, { reminders: [] }));
    vi.advanceTimersByTime(refused!.retryAfter!);
    expect(await as.mutation(api.reminders.replace, { reminders: [] })).toEqual({ status: "ok" });
    expect(await as.query(api.reminders.list, {})).toEqual([]);
  });

  test("a count larger than the whole bucket takes all of it, and is not refused for good", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t, "authuser_a");
    await t.run((ctx) => spend(ctx, "noteBytes", userId, LIMITS.noteBytes.capacity * 4));
    // The bucket is empty: an edit pushed now waits, and nothing of it is kept.
    const refused = await refusal(
      as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [
          {
            kind: "note",
            opId: "op-1",
            noteId: "note-1",
            create: { noteKind: "note", folderId: null, sortKey: "m" },
          },
        ],
      }),
    );
    expect(refused?.code).toBe("RATE_LIMITED");
    expect(await t.run((ctx) => ctx.db.query("notes").collect())).toEqual([]);
    // Full again an hour on at the most (rate a bucket an hour or more).
    vi.advanceTimersByTime(60 * MINUTE);
    await t.run((ctx) => spend(ctx, "noteBytes", userId, LIMITS.noteBytes.capacity * 4));
  });
});
