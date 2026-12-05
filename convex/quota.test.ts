import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { uploadAs } from "../tests/helpers/convex-upload";

const modules = import.meta.glob("./**/*.ts");
process.env.CONVEX_SITE_URL = "https://convex.test";

const AUTH = "authuser_quota";
const MB = 1024 * 1024;
/** The overdraft for a quota this small: its floor (lib/quota). */
const OVERDRAFT = 8 * MB;

function setup() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  return t;
}
type T = ReturnType<typeof setup>;

/** An account with a 1 MB quota, already holding `usedBytes`, and one note. */
async function signedIn(t: T, usedBytes = 0) {
  const userId = await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId: AUTH,
      email: "quota@example.com",
      role: "user",
      quotaBytes: MB,
      usedBytes,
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
  const as = t.withIdentity({ subject: AUTH });
  await as.mutation(api.sync.push, {
    deviceId: "device-1",
    ops: [
      {
        kind: "note",
        opId: "create-n1",
        noteId: "n1",
        create: { noteKind: "note", folderId: null, sortKey: "m" },
      },
    ],
  });
  return { as, userId };
}

/** A file of `size` bytes, uploaded as a device uploads one. */
const upload = (as: Parameters<typeof uploadAs>[0], size: number) =>
  uploadAs(as, new Uint8Array(size));

const fileCount = (t: T) =>
  t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).length);

const used = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.get(userId))!.usedBytes);

describe("a snapshot put in place of a note's body", () => {
  test("past the quota and its overdraft is refused, and its upload let go of", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t);
    const storageId = await upload(as, MB + OVERDRAFT + 1);
    const result = await as.mutation(api.notes.compact, {
      noteId: "n1",
      keyEpoch: 0,
      coversThroughSeq: 0,
      storageId,
      size: 1,
    });
    expect(result).toEqual({ status: "rejected", reason: "quotaExceeded" });
    expect(await fileCount(t)).toBe(0);
    expect(await used(t, userId)).toBe(0);
  });

  test("within the overdraft is taken, so a note at the edge of its quota still compacts", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t, MB);
    const storageId = await upload(as, 1000);
    const result = await as.mutation(api.notes.compact, {
      noteId: "n1",
      keyEpoch: 0,
      coversThroughSeq: 0,
      storageId,
      size: 1000,
    });
    expect(result).toEqual({ status: "ok" });
    expect(await used(t, userId)).toBe(MB + 1000);
  });
});

describe("a lock", () => {
  test("whose sealed snapshot is past the quota is refused before anything changes", async () => {
    const t = setup();
    const { as } = await signedIn(t);
    const storageId = await upload(as, MB + OVERDRAFT + 1);
    const result = await as.mutation(api.vault.lockNote, {
      noteId: "n1",
      keyEpoch: 1,
      coversThroughSeq: 0,
      wrappedKey: { ct: new Uint8Array(48).buffer, iv: new Uint8Array(12).buffer },
      titleSealed: { ct: new Uint8Array(32).buffer, iv: new Uint8Array(12).buffer },
      snapshot: { storageId, size: 1, iv: new Uint8Array(12).buffer },
      attachments: [],
      ts: { t: 2000, d: "device-1" },
    });
    expect(result).toEqual({ status: "rejected", reason: "quotaExceeded" });
    const note = await t.run(async (ctx) =>
      ctx.db
        .query("notes")
        .filter((q) => q.eq(q.field("noteId"), "n1"))
        .unique(),
    );
    expect(note?.locked).toBe(false);
  });
});

describe("a version", () => {
  test("far larger than its note is not kept, and its upload is let go of", async () => {
    const t = setup();
    const { as } = await signedIn(t);
    const storageId = await upload(as, 256 * 1024 + 1);
    const result = await as.mutation(api.versions.save, { noteId: "n1", keyEpoch: 0, storageId });
    expect(result).toEqual({ status: "rejected", reason: "tooLarge" });
    expect(await fileCount(t)).toBe(0);
  });

  test("about the note's size is kept", async () => {
    const t = setup();
    const { as } = await signedIn(t);
    const storageId = await upload(as, 1000);
    expect(await as.mutation(api.versions.save, { noteId: "n1", keyEpoch: 0, storageId })).toEqual({
      status: "ok",
    });
  });
});

describe("sizes a request made by hand gives", () => {
  const lockWith = (as: Parameters<typeof upload>[0], snapshot: Record<string, unknown>) =>
    as.mutation(api.vault.lockNote, {
      noteId: "n1",
      keyEpoch: 1,
      coversThroughSeq: 0,
      wrappedKey: { ct: new Uint8Array(48).buffer, iv: new Uint8Array(12).buffer },
      titleSealed: { ct: new Uint8Array(32).buffer, iv: new Uint8Array(12).buffer },
      snapshot: { iv: new Uint8Array(12).buffer, ...snapshot } as never,
      attachments: [],
      ts: { t: 2000, d: "device-1" },
    });
  const usage = (t: T, userId: Id<"users">) =>
    t.run(async (ctx) => {
      const user = (await ctx.db.get(userId))!;
      return { used: user.usedBytes, reserved: user.reservedBytes };
    });

  test("not a number, for a file's room: refused, and the account's sums stay numbers", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t);
    for (const bytes of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
      const result = await as.mutation(api.attachments.reserve, {
        attachmentId: "f",
        noteId: "n1",
        bytes,
        mime: "image/webp",
        name: "f.webp",
        width: 1,
        height: 1,
        locked: false,
        category: "image",
        sha256: "0".repeat(64),
      });
      expect(result.status, String(bytes)).toBe("rejected");
    }
    expect(await usage(t, userId)).toEqual({ used: 0, reserved: 0 });
  });

  test("a lock's snapshot neither inline nor a file, or both, is refused: its size is never the one given", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t, 5000);
    expect(await lockWith(as, { size: -5000 })).toEqual({
      status: "rejected",
      reason: "badSnapshot",
    });
    expect(await lockWith(as, { size: Number.NaN })).toMatchObject({ status: "rejected" });
    const storageId = await upload(as, 10);
    expect(
      await lockWith(as, { storageId, payload: new Uint8Array(800_000).buffer, size: 10 }),
    ).toEqual({ status: "rejected", reason: "badSnapshot" });
    expect((await usage(t, userId)).used).toBe(5000);
  });

  test("a compaction with its snapshot both inline and a file is refused", async () => {
    const t = setup();
    const { as } = await signedIn(t);
    const storageId = await upload(as, 10);
    expect(
      await as.mutation(api.notes.compact, {
        noteId: "n1",
        keyEpoch: 0,
        coversThroughSeq: 0,
        payload: new Uint8Array(800_000).buffer,
        storageId,
        size: 10,
      }),
    ).toEqual({ status: "rejected", reason: "badSnapshot" });
  });
});

describe("an account's versions", () => {
  test("take at most its quota all together, counted down as they go", async () => {
    const t = setup();
    const { as, userId } = await signedIn(t);
    await t.run((ctx) => ctx.db.patch(userId, { quotaBytes: 2500 }));
    const save = async (size: number, beforeRestore = true) =>
      as.mutation(api.versions.save, {
        noteId: "n1",
        keyEpoch: 0,
        storageId: await upload(as, size),
        beforeRestore,
      });
    expect(await save(1000)).toEqual({ status: "ok" });
    expect(await save(1000)).toEqual({ status: "ok" });
    expect(await save(1000)).toEqual({ status: "rejected", reason: "tooLarge" });
    const kept = () => t.run(async (ctx) => (await ctx.db.get(userId))!.versionBytes);
    expect(await kept()).toBe(2000);
    await t.run(async (ctx) => {
      const note = await ctx.db.query("notes").first();
      await ctx.db.patch(note!._id, { deletedAt: Date.now() });
    });
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["n1"] });
    expect(await kept()).toBe(0);
  });

  test("a few dozen an hour at most, before a restore or not", async () => {
    const t = setup();
    const { as } = await signedIn(t);
    const results: string[] = [];
    for (let index = 0; index < 22; index += 1) {
      const result = await as.mutation(api.versions.save, {
        noteId: "n1",
        keyEpoch: 0,
        storageId: await upload(as, 10),
        beforeRestore: true,
      });
      results.push(result.status === "ok" ? "ok" : result.reason!);
    }
    expect(results.filter((status) => status === "ok")).toHaveLength(20);
    expect(results.slice(20)).toEqual(["tooSoon", "tooSoon"]);
  });
});
