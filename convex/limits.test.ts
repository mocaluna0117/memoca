import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import { MAX_SORT_KEY, MAX_TEXT, withinLimits } from "./lib/limits";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
process.env.CONVEX_SITE_URL = "https://convex.test";

const AUTH = "authuser_limits";

async function signedIn() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId: AUTH,
      email: "limits@example.com",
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
  return { t, as: t.withIdentity({ subject: AUTH }) };
}

const noteOp = (noteId: string, title: string, sortKey = "m") => ({
  kind: "note" as const,
  opId: `op-${noteId}`,
  noteId,
  create: { noteKind: "note" as const, folderId: null, sortKey },
  title: { value: title, preview: null, ts: { t: 1000, d: "device-1" } },
});

describe("a note's or folder's details", () => {
  test("as long as the app makes them are taken; past the limits, that op alone is refused", async () => {
    const { t, as } = await signedIn();
    const result = await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [
        noteOp("ok", "あ".repeat(160), "m".repeat(MAX_SORT_KEY)),
        noteOp("long-title", "あ".repeat(MAX_TEXT + 1)),
        noteOp("long-key", "題", "m".repeat(MAX_SORT_KEY + 1)),
        {
          kind: "folder",
          opId: "op-f",
          folderId: "f",
          create: { parentId: null, sortKey: "m", system: null },
          // A stamp's device id is held to them too.
          name: { value: "名前", icon: null, ts: { t: 1000, d: "d".repeat(MAX_TEXT + 1) } },
        },
      ],
    });
    expect(result.results.map((r) => [r.opId, r.status, r.reason])).toEqual([
      ["op-ok", "ok", undefined],
      ["op-long-title", "rejected", "tooLong"],
      ["op-long-key", "rejected", "tooLong"],
      ["op-f", "rejected", "tooLong"],
    ]);
    const kept = await t.run(async (ctx) => (await ctx.db.query("notes").collect()).map((n) => n.noteId));
    expect(kept).toEqual(["ok"]);
  });

  test("a file's name past the limit is refused before anything is reserved", async () => {
    const { as } = await signedIn();
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("n", "題")] });
    const result = await as.mutation(api.attachments.reserve, {
      attachmentId: "a1",
      noteId: "n",
      bytes: 100,
      mime: "image/png",
      name: `${"x".repeat(MAX_TEXT)}.png`,
      width: 1,
      height: 1,
      locked: false,
      category: "image",
    });
    expect(result).toMatchObject({ status: "rejected", reason: "tooLong" });
  });
});

describe("withinLimits", () => {
  test("a note's body is held to its own limits, other bytes to the sealed one", () => {
    const big = new ArrayBuffer(64 * 1024);
    expect(withinLimits({ payload: big })).toBe(true);
    expect(withinLimits({ sealed: { ct: big, iv: new ArrayBuffer(12) } })).toBe(false);
    expect(withinLimits({ list: ["a", "b".repeat(MAX_TEXT + 1)] })).toBe(false);
  });
});
