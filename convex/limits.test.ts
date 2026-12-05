import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { MAX_ID, MAX_SEALED_BYTES, MAX_SORT_KEY, MAX_TEXT, withinLimits } from "./lib/limits";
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

describe("the rows every account's jobs read", () => {
  test("hold ids, nonces and sealed details to what the app makes", () => {
    expect(withinLimits({ noteId: "n".repeat(MAX_ID) })).toBe(true);
    expect(withinLimits({ noteId: "n".repeat(MAX_ID + 1) })).toBe(false);
    expect(withinLimits({ noteIds: ["a", "b".repeat(MAX_ID + 1)] })).toBe(false);
    expect(withinLimits({ contentIv: new ArrayBuffer(12) })).toBe(true);
    expect(withinLimits({ contentIv: new ArrayBuffer(64) })).toBe(false);
    expect(withinLimits({ metaSealed: { ct: new ArrayBuffer(MAX_SEALED_BYTES + 1), iv: new ArrayBuffer(12) } })).toBe(
      false,
    );
    // A passkey's credential id may be long by its standard.
    expect(withinLimits({ credentialId: "c".repeat(1364) })).toBe(true);
  });

  test("a locked note's files are not swapped in with sealed details larger than a reservation takes", async () => {
    const { t, as } = await signedIn();
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(1)])));
    const result = await as.mutation(api.vault.lockAttachments, {
      noteId: "n",
      attachments: [
        {
          attachmentId: "a1",
          storageId,
          bytes: 1,
          metaSealed: { ct: new ArrayBuffer(MAX_SEALED_BYTES + 1), iv: new ArrayBuffer(12) },
          wrappedKey: { ct: new ArrayBuffer(48), iv: new ArrayBuffer(12) },
          contentIv: new ArrayBuffer(12),
        },
      ],
    });
    expect(result).toEqual({ status: "rejected", reason: "tooLong" });
  });

  test("the vault's record is held to its size, and its changes to a few at a time", async () => {
    const { as } = await signedIn();
    const wrap = (ct: number) => ({ ct: new ArrayBuffer(ct), iv: new ArrayBuffer(12) });
    await expect(
      as.mutation(api.vault.setup, {
        argon: { m: 1, t: 1, p: 1 },
        saltPw: new ArrayBuffer(16),
        pwWrap: wrap(MAX_SEALED_BYTES + 1),
        recWrap: { hkdfSalt: new ArrayBuffer(16), ...wrap(48) },
      }),
    ).rejects.toThrow();
    let refused = 0;
    for (let i = 0; i < 30; i += 1) {
      try {
        await as.mutation(api.vault.rewrap, { pwWrap: wrap(48) });
      } catch {
        refused += 1;
      }
    }
    expect(refused).toBeGreaterThan(0);
  });

  test("the hourly release goes on past a batch, in runs of its own, until every reservation is released", async () => {
    vi.useFakeTimers();
    try {
      const { t } = await signedIn();
      await t.run(async (ctx) => {
        const user = (await ctx.db.query("users").first())!;
        await ctx.db.patch(user._id, { reservedBytes: 250 });
        for (let i = 0; i < 250; i += 1) {
          await ctx.db.insert("attachments", {
            userId: user._id,
            attachmentId: `a${i}`,
            noteId: "n",
            status: "reserved",
            storageId: null,
            reservedBytes: 1,
            bytes: 0,
            expiresAt: 1,
            createdAt: 1,
            mime: "image/png",
            name: null,
            width: null,
            height: null,
            locked: false,
            category: "image",
            seq: 0,
            deletedAt: null,
            unreferencedAt: null,
          });
        }
      });
      await t.mutation(internal.attachments.reapReservations, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const user = await t.run(async (ctx) => ctx.db.query("users").first());
      // Before: 200 an hour, the rest the hour after.
      expect(user!.reservedBytes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
