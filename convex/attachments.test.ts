import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  MAX_REPLACED_PER_CALL,
  REPLACED_GRACE_MS,
  TOMBSTONE_MS,
  UNREFERENCED_GRACE_MS,
} from "./lib/constants";
import schema from "./schema";
import { CLAIM_TTL_MS } from "./lib/files";
import { hexSha256 } from "../tests/helpers/convex-upload";

/**
 * convex-test needs to find every function module itself, which its bundler
 * does through import.meta.glob under Vite.
 */
const modules = import.meta.glob("./**/*.ts");

const AUTH_A = "authuser_a";
const AUTH_B = "authuser_b";

// getUser only accepts tokens minted by this deployment, identified by its own
// site URL. Set once for the whole file, as in sync.test.ts.
process.env.CONVEX_SITE_URL = "https://convex.test";

const DAY = 24 * 60 * 60 * 1000;

/** What a reservation says of the file the tests send: 100 bytes of zeros. */
const ZEROS_100 = await hexSha256(new Blob([new Uint8Array(100)]));

function setup() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  return t;
}
type T = ReturnType<typeof setup>;
type Caller = ReturnType<T["withIdentity"]>;

async function seedUser(t: T, authId: string, usedBytes = 0): Promise<Id<"users">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId,
      email: `${authId}@example.com`,
      role: "user",
      quotaBytes: 10_000_000,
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
}

async function pushNote(as: Caller, noteId: string) {
  await as.mutation(api.sync.push, {
    deviceId: "device-1",
    ops: [
      {
        kind: "note",
        opId: `op-${noteId}-${Math.random()}`,
        noteId,
        create: { noteKind: "note", folderId: null, sortKey: "m" },
      },
    ],
  });
}

/** Stands in for an edit reaching the server: the note moves on. */
const edit = (t: T, noteId: string, lastUpdateSeq: number) =>
  t.run(async (ctx) => {
    const note = await ctx.db
      .query("notes")
      .filter((q) => q.eq(q.field("noteId"), noteId))
      .unique();
    await ctx.db.patch(note!._id, { lastUpdateSeq });
  });

async function storeFile(
  t: T,
  userId: Id<"users">,
  noteId: string,
  attachmentId: string,
  bytes = 100,
  over: Partial<Doc<"attachments">> = {},
) {
  await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob([new Uint8Array(bytes)]));
    await ctx.db.insert("attachments", {
      userId,
      attachmentId,
      noteId,
      status: "committed",
      storageId,
      reservedBytes: 0,
      bytes,
      mime: "image/webp",
      name: `${attachmentId}.webp`,
      locked: false,
      width: 10,
      height: 10,
      unreferencedAt: null,
      deletedAt: null,
      expiresAt: null,
      seq: 1,
      createdAt: 0,
      ...over,
    });
  });
}

const file = (t: T, attachmentId: string) =>
  t.run(async (ctx) =>
    ctx.db
      .query("attachments")
      .filter((q) => q.eq(q.field("attachmentId"), attachmentId))
      .unique(),
  );

const noteRow = (t: T, noteId: string) =>
  t.run(async (ctx) =>
    ctx.db
      .query("notes")
      .filter((q) => q.eq(q.field("noteId"), noteId))
      .unique(),
  );

const report = (as: Caller, noteId: string, throughSeq: number, refs: string[]) =>
  as.mutation(api.attachments.reportRefs, { noteId, throughSeq, refs });

const sweep = (t: T, now: number) => t.mutation(internal.attachments.sweepUnreferenced, { now });

describe("reporting which files a note uses", () => {
  test("a new note starts out reported, and the report travels with the note", async () => {
    const t = setup();
    await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    expect((await noteRow(t, "n1"))?.refsThroughSeq).toBe(0);

    await edit(t, "n1", 5);
    expect(await report(as, "n1", 5, [])).toEqual({ status: "ok" });
    const row = await noteRow(t, "n1");
    expect(row?.refsThroughSeq).toBe(5);
    const pulled = await as.query(api.sync.pull, { since: 0 });
    expect(pulled?.notes.find((n: { noteId: string }) => n.noteId === "n1")).toMatchObject({
      refsThroughSeq: 5,
    });
  });

  test("a report from a copy that is not the latest is refused", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "img");
    await edit(t, "n1", 7);
    expect(await report(as, "n1", 6, [])).toEqual({ status: "stale" });
    // Nothing was judged from it.
    expect((await file(t, "img"))?.unreferencedAt).toBeNull();
    expect((await noteRow(t, "n1"))?.refsThroughSeq).toBe(0);
  });

  test("a file the note stops using is marked unused, and unmarked when it is used again", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "img");
    await edit(t, "n1", 2);
    await report(as, "n1", 2, ["img"]);
    expect((await file(t, "img"))?.unreferencedAt).toBeNull();

    await edit(t, "n1", 3);
    await report(as, "n1", 3, []);
    expect((await file(t, "img"))?.unreferencedAt).toEqual(expect.any(Number));

    // Undone, or pasted back: in use again.
    await edit(t, "n1", 4);
    await report(as, "n1", 4, ["img"]);
    expect((await file(t, "img"))?.unreferencedAt).toBeNull();
  });

  test("a file the note stopped using before reports existed is caught by its first report", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "kept");
    await storeFile(t, userId, "n1", "trimmed-original");
    await edit(t, "n1", 9);
    await report(as, "n1", 9, ["kept"]);
    expect((await file(t, "kept"))?.unreferencedAt).toBeNull();
    expect((await file(t, "trimmed-original"))?.unreferencedAt).toEqual(expect.any(Number));
  });

  test("a file copied into another note stays in use while that note uses it", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await pushNote(as, "b");
    await storeFile(t, userId, "a", "shared");
    await edit(t, "b", 2);
    await report(as, "b", 2, ["shared"]);

    // Removed from the note it was uploaded to: still shown in b.
    await edit(t, "a", 3);
    await report(as, "a", 3, []);
    expect((await file(t, "shared"))?.unreferencedAt).toBeNull();

    // Removed from b too: now nothing uses it.
    await edit(t, "b", 4);
    await report(as, "b", 4, []);
    expect((await file(t, "shared"))?.unreferencedAt).toEqual(expect.any(Number));
  });

  test("another person's notes and files are out of reach", async () => {
    const t = setup();
    const userA = await seedUser(t, AUTH_A);
    await seedUser(t, AUTH_B);
    const asA = t.withIdentity({ subject: AUTH_A });
    const asB = t.withIdentity({ subject: AUTH_B });
    await pushNote(asA, "a1");
    await storeFile(t, userA, "a1", "img");
    await edit(t, "a1", 2);
    await report(asA, "a1", 2, ["img"]);

    expect(await report(asB, "a1", 2, [])).toEqual({ status: "rejected", reason: "unknownNote" });
    // B naming A's file in B's own note changes nothing for A.
    await pushNote(asB, "b1");
    await edit(t, "b1", 3);
    await report(asB, "b1", 3, ["img"]);
    await edit(t, "a1", 4);
    await report(asA, "a1", 4, []);
    expect((await file(t, "img"))?.unreferencedAt).toEqual(expect.any(Number));
  });

  test("too many files in one report is refused", async () => {
    const t = setup();
    await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    const refs = Array.from({ length: 501 }, (_, i) => `f${i}`);
    expect(await report(as, "n1", 0, refs)).toEqual({ status: "rejected", reason: "tooMany" });
  });
});

describe("the daily sweep", () => {
  async function unusedFile(t: T, bytes = 100) {
    const userId = await seedUser(t, AUTH_A, 1_000);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "img", bytes);
    await edit(t, "n1", 2);
    await report(as, "n1", 2, []);
    const markedAt = (await file(t, "img"))!.unreferencedAt!;
    return { userId, as, markedAt };
  }

  test("keeps an unused file for 30 days, then deletes it and gives its bytes back", async () => {
    const t = setup();
    const { userId, markedAt } = await unusedFile(t, 100);

    expect((await sweep(t, markedAt + UNREFERENCED_GRACE_MS - DAY)).deleted).toBe(0);
    expect((await file(t, "img"))?.deletedAt).toBeNull();

    const result = await sweep(t, markedAt + UNREFERENCED_GRACE_MS + DAY);
    expect(result.deleted).toBe(1);
    const row = await file(t, "img");
    // A tombstone with a new seq, so devices drop their copies.
    expect(row).toMatchObject({ storageId: null, deletedAt: expect.any(Number), unreferencedAt: null });
    expect(row!.seq).toBeGreaterThan(1);
    // Nothing about the file is kept, its name included.
    expect(row).toMatchObject({ name: null, mime: null, width: null, height: null });
    const user = await t.run((ctx) => ctx.db.get(userId));
    expect(user?.usedBytes).toBe(900);
    const stored = await t.run((ctx) => ctx.db.system.query("_storage").collect());
    expect(stored).toHaveLength(0);
  });

  test("keeps it if it is used again within the 30 days", async () => {
    const t = setup();
    const { as, markedAt } = await unusedFile(t);
    await edit(t, "n1", 3);
    await report(as, "n1", 3, ["img"]);
    expect((await sweep(t, markedAt + UNREFERENCED_GRACE_MS + DAY)).deleted).toBe(0);
    expect((await file(t, "img"))?.deletedAt).toBeNull();
  });

  test("deletes nothing while any note of the user has an edit not yet reported", async () => {
    const t = setup();
    const { as, markedAt } = await unusedFile(t);
    // Another note changed and nobody has reported it: it might name the file.
    await pushNote(as, "other");
    await edit(t, "other", 5);
    const later = markedAt + UNREFERENCED_GRACE_MS + DAY;
    expect(await sweep(t, later)).toMatchObject({ deleted: 0, waiting: 1 });
    expect((await file(t, "img"))?.deletedAt).toBeNull();

    await report(as, "other", 5, []);
    expect((await sweep(t, later)).deleted).toBe(1);
  });

  test("another account's many files waiting on a report do not keep the sweep from this one's", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const { markedAt } = await unusedFile(t);
      // Account B: 1500 unused files marked earlier (so read first), and a
      // note it never reports, so none of them can go.
      const userB = await seedUser(t, AUTH_B);
      const asB = t.withIdentity({ subject: AUTH_B });
      await pushNote(asB, "b-unreported");
      await edit(t, "b-unreported", 9);
      await t.run(async (ctx) => {
        for (let i = 0; i < 1500; i += 1) {
          await ctx.db.insert("attachments", {
            userId: userB,
            attachmentId: `b-${i}`,
            noteId: "b-unreported",
            status: "committed",
            storageId: null,
            reservedBytes: 0,
            bytes: 1,
            mime: "image/webp",
            name: null,
            locked: false,
            width: null,
            height: null,
            unreferencedAt: 1,
            deletedAt: null,
            expiresAt: null,
            seq: 1,
            createdAt: 0,
          });
        }
      });
      await sweep(t, markedAt + UNREFERENCED_GRACE_MS + DAY);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect((await file(t, "img"))?.deletedAt).not.toBeNull();
      expect((await file(t, "b-0"))?.deletedAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a note in the trash still counts, and must be reported too", async () => {
    const t = setup();
    const { as, markedAt } = await unusedFile(t);
    await pushNote(as, "trashed");
    await t.run(async (ctx) => {
      const note = await ctx.db
        .query("notes")
        .filter((q) => q.eq(q.field("noteId"), "trashed"))
        .unique();
      await ctx.db.patch(note!._id, { deletedAt: Date.now(), lastUpdateSeq: 4 });
    });
    expect((await sweep(t, markedAt + UNREFERENCED_GRACE_MS + DAY)).deleted).toBe(0);
  });

  test("removes uploads that never completed", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    await t.run(async (ctx) => {
      await ctx.db.insert("attachments", {
        userId,
        attachmentId: "abandoned",
        noteId: "n1",
        status: "orphan",
        storageId: null,
        reservedBytes: 0,
        bytes: 0,
        mime: "image/webp",
        name: null,
        locked: false,
        width: null,
        height: null,
        unreferencedAt: null,
        deletedAt: null,
        expiresAt: null,
        seq: 1,
        createdAt: 0,
      });
    });
    expect((await sweep(t, Date.now())).orphans).toBe(1);
    expect(await file(t, "abandoned")).toBeNull();
  });
});

describe("deleting unused files now", () => {
  async function unusedFile(t: T, bytes = 100) {
    const userId = await seedUser(t, AUTH_A, 1_000);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "img", bytes);
    await edit(t, "n1", 2);
    await report(as, "n1", 2, []);
    return { userId, as };
  }
  /** As if it had been unused for an hour. */
  const age = (t: T, attachmentId: string) =>
    t.run(async (ctx) => {
      const row = await ctx.db
        .query("attachments")
        .filter((q) => q.eq(q.field("attachmentId"), attachmentId))
        .unique();
      await ctx.db.patch(row!._id, { unreferencedAt: Date.now() - 60 * 60 * 1000 });
    });

  test("deletes them at once, and gives their bytes back", async () => {
    const t = setup();
    const { userId, as } = await unusedFile(t, 100);
    await age(t, "img");
    expect(await as.mutation(api.attachments.deleteUnusedNow, {})).toMatchObject({
      status: "ok",
      deleted: 1,
      freed: 100,
    });
    expect(await file(t, "img")).toMatchObject({ storageId: null, deletedAt: expect.any(Number) });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(900);
  });

  test("not one unused only a moment ago, which a paste may use again", async () => {
    const t = setup();
    const { as } = await unusedFile(t);
    expect((await as.mutation(api.attachments.deleteUnusedNow, {})).deleted).toBe(0);
    expect((await file(t, "img"))?.deletedAt).toBeNull();
  });

  test("nothing while a note has an edit not yet reported, which may use them", async () => {
    const t = setup();
    const { as } = await unusedFile(t);
    await age(t, "img");
    await pushNote(as, "other");
    await edit(t, "other", 5);
    expect(await as.mutation(api.attachments.deleteUnusedNow, {})).toMatchObject({
      status: "notReported",
      deleted: 0,
    });
    expect((await file(t, "img"))?.deletedAt).toBeNull();
  });

  test("not one another note uses, which is unmarked instead", async () => {
    const t = setup();
    const { as } = await unusedFile(t);
    await age(t, "img");
    await pushNote(as, "n2");
    await edit(t, "n2", 3);
    await report(as, "n2", 3, ["img"]);
    expect((await as.mutation(api.attachments.deleteUnusedNow, {})).deleted).toBe(0);
    expect(await file(t, "img")).toMatchObject({ deletedAt: null, unreferencedAt: null });
  });

  test("only the caller's", async () => {
    const t = setup();
    await unusedFile(t);
    await age(t, "img");
    await seedUser(t, AUTH_B);
    const asB = t.withIdentity({ subject: AUTH_B });
    expect((await asB.mutation(api.attachments.deleteUnusedNow, {})).deleted).toBe(0);
    expect((await file(t, "img"))?.deletedAt).toBeNull();
  });
});

describe("a file a smaller copy of itself replaced", () => {
  const HOUR = DAY / 24;

  /** A PNG in note n1 and its WebP copy, stored; n1 is yet to say it shows the copy. */
  async function copied(t: T) {
    const userId = await seedUser(t, AUTH_A, 1_000);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "png", 800, { mime: "image/png", name: "image.png" });
    await storeFile(t, userId, "n1", "webp", 100);
    await edit(t, "n1", 2);
    await report(as, "n1", 2, ["png"]);
    return { userId, as };
  }

  /** n1's devices say it shows the copy now: the original goes unused, between the two times given. */
  async function reportCopy(t: T, as: Caller, seq = 3) {
    await edit(t, "n1", seq);
    const before = Date.now();
    await report(as, "n1", seq, ["webp"]);
    return { before, after: Date.now() };
  }

  const mark = (as: Caller, replaced: { original: string; copy: string }[]) =>
    as.mutation(api.attachments.markReplaced, { replaced });

  test("is kept a week, not thirty days, once no note uses it", async () => {
    expect(REPLACED_GRACE_MS).toBe(7 * DAY);
    const t = setup();
    const { userId, as } = await copied(t);
    expect(await mark(as, [{ original: "png", copy: "webp" }])).toEqual({ status: "ok", marked: 1 });
    // Still shown until n1 says otherwise.
    expect((await file(t, "png"))?.unreferencedAt).toBeNull();
    const { before, after } = await reportCopy(t, as);

    expect((await sweep(t, before + REPLACED_GRACE_MS - HOUR)).deleted).toBe(0);
    expect((await file(t, "png"))?.deletedAt).toBeNull();
    expect((await sweep(t, after + REPLACED_GRACE_MS + HOUR)).deleted).toBe(1);
    expect(await file(t, "png")).toMatchObject({ storageId: null, deletedAt: expect.any(Number) });
    // The copy stays, and the original's bytes come back.
    expect((await file(t, "webp"))?.deletedAt).toBeNull();
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(200);
  });

  test("that is unused already when marked counts from then", async () => {
    const t = setup();
    const { as } = await copied(t);
    const { after } = await reportCopy(t, as);
    const marked = Date.now();
    await mark(as, [{ original: "png", copy: "webp" }]);
    expect((await sweep(t, marked + REPLACED_GRACE_MS - HOUR)).deleted).toBe(0);
    expect((await sweep(t, after + REPLACED_GRACE_MS + HOUR)).deleted).toBe(1);
  });

  test("is not marked for a copy the server does not hold", async () => {
    const t = setup();
    const { userId, as } = await copied(t);
    await storeFile(t, userId, "n1", "uploading", 0, { status: "reserved", storageId: null });
    await storeFile(t, userId, "n1", "gone", 0, { storageId: null, deletedAt: Date.now() });
    expect(
      await mark(as, [
        { original: "png", copy: "uploading" },
        { original: "png", copy: "gone" },
        { original: "png", copy: "never-staged" },
        { original: "png", copy: "png" },
      ]),
    ).toEqual({ status: "ok", marked: 0 });
    expect((await file(t, "png"))?.replacedAt).toBeUndefined();
    // So once unused it has the thirty days of any file.
    const { after } = await reportCopy(t, as);
    expect((await sweep(t, after + REPLACED_GRACE_MS + HOUR)).deleted).toBe(0);
  });

  test("is kept while a note still shows it, and with the sweep's every other check", async () => {
    const t = setup();
    const { as } = await copied(t);
    // Another note shows the original too, and is yet to be rewritten.
    await pushNote(as, "n2");
    await edit(t, "n2", 4);
    await report(as, "n2", 4, ["png"]);
    await mark(as, [{ original: "png", copy: "webp" }]);
    const { after } = await reportCopy(t, as);
    // n1's report settles the original as still in use (n2), and it keeps its mark.
    expect(await file(t, "png")).toMatchObject({ unreferencedAt: null, replacedAt: expect.any(Number) });
    expect((await sweep(t, after + UNREFERENCED_GRACE_MS + DAY)).deleted).toBe(0);

    // n2 moves to the copy too: a week from then, and only once every note has reported.
    await edit(t, "n2", 5);
    const gone = Date.now();
    await report(as, "n2", 5, ["webp"]);
    await pushNote(as, "n3");
    await edit(t, "n3", 6);
    expect(await sweep(t, gone + REPLACED_GRACE_MS + HOUR)).toMatchObject({ deleted: 0, waiting: 1 });
    await report(as, "n3", 6, []);
    expect((await sweep(t, gone + REPLACED_GRACE_MS + HOUR)).deleted).toBe(1);
  });

  test("used again after it had gone, it gets the thirty days of any file", async () => {
    const t = setup();
    const { as } = await copied(t);
    await mark(as, [{ original: "png", copy: "webp" }]);
    await reportCopy(t, as);
    // Back in n1: the copy refused later, say, and the note put back to the original.
    await edit(t, "n1", 4);
    await report(as, "n1", 4, ["png"]);
    expect(await file(t, "png")).toMatchObject({ unreferencedAt: null });
    expect((await file(t, "png"))?.replacedAt).toBeUndefined();
    const { after } = await reportCopy(t, as, 5);
    expect((await sweep(t, after + REPLACED_GRACE_MS + HOUR)).deleted).toBe(0);
    expect((await sweep(t, after + UNREFERENCED_GRACE_MS + HOUR)).deleted).toBe(1);
  });

  test("shows in the storage breakdown as deleted a week on", async () => {
    const t = setup();
    const { as } = await copied(t);
    await mark(as, [{ original: "png", copy: "webp" }]);
    const { before, after } = await reportCopy(t, as);
    const usage = await as.query(api.usage.breakdown, {});
    expect(usage.unused).toMatchObject({ count: 1, bytes: 800 });
    expect(usage.unused.nextDeleteAt).toBeGreaterThanOrEqual(before + REPLACED_GRACE_MS);
    expect(usage.unused.nextDeleteAt).toBeLessThanOrEqual(after + REPLACED_GRACE_MS);
  });

  test("is marked only for its owner, with a copy of theirs, and never by more than a call may name", async () => {
    const t = setup();
    const a = await seedUser(t, AUTH_A);
    const b = await seedUser(t, AUTH_B);
    await storeFile(t, b, "nb", "theirs", 100, { mime: "image/png" });
    await storeFile(t, b, "nb", "their-copy", 10);
    await storeFile(t, a, "na", "mine", 100, { mime: "image/png" });
    await storeFile(t, a, "na", "copy", 10);
    await storeFile(t, a, "na", "uploading", 0, { status: "reserved", storageId: null, mime: "image/png" });
    const as = t.withIdentity({ subject: AUTH_A });
    expect(
      await mark(as, [
        { original: "theirs", copy: "copy" },
        { original: "mine", copy: "their-copy" },
        { original: "uploading", copy: "copy" },
        { original: "missing", copy: "copy" },
      ]),
    ).toEqual({ status: "ok", marked: 0 });
    for (const id of ["theirs", "mine", "uploading"]) {
      expect((await file(t, id))?.replacedAt, id).toBeUndefined();
    }
    const most = Array.from({ length: MAX_REPLACED_PER_CALL }, (_, i) => ({ original: `f${i}`, copy: "copy" }));
    expect(await mark(as, most)).toMatchObject({ status: "ok" });
    expect(await mark(as, [...most, { original: "one-more", copy: "copy" }])).toMatchObject({
      status: "rejected",
    });
  });

  test("a file not replaced goes on counting thirty days", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 1_000);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "n1");
    await storeFile(t, userId, "n1", "kept", 100);
    await edit(t, "n1", 2);
    const before = Date.now();
    await report(as, "n1", 2, []);
    const after = Date.now();
    // Counted from when it went, not from some time before.
    const since = (await file(t, "kept"))!.unreferencedAt!;
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(after);
    expect((await sweep(t, after + REPLACED_GRACE_MS + DAY)).deleted).toBe(0);
    expect((await sweep(t, after + UNREFERENCED_GRACE_MS + DAY)).deleted).toBe(1);
  });
});

describe("which notes use a file", () => {
  test("every note that reported it, once each, and only the asker's", async () => {
    const t = setup();
    const a = await seedUser(t, AUTH_A);
    const b = await seedUser(t, AUTH_B);
    await t.run(async (ctx) => {
      for (const noteId of ["n1", "n2"]) {
        await ctx.db.insert("attachmentRefs", { userId: a, noteId, attachmentId: "img" });
      }
      await ctx.db.insert("attachmentRefs", { userId: b, noteId: "theirs", attachmentId: "img" });
    });
    const used = await t
      .withIdentity({ subject: AUTH_A })
      .query(api.attachments.usedBy, { attachmentIds: ["img", "unused"] });
    expect({ ...used, img: [...used.img!].sort() }).toEqual({ img: ["n1", "n2"], unused: [] });
  });
});

describe("purging a note from the trash", () => {
  async function trash(t: T, noteId: string) {
    await t.run(async (ctx) => {
      const note = await ctx.db
        .query("notes")
        .filter((q) => q.eq(q.field("noteId"), noteId))
        .unique();
      await ctx.db.patch(note!._id, { deletedAt: Date.now() });
    });
  }

  test("keeps a file another note still shows, and frees only what it deletes", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 300);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await pushNote(as, "b");
    await storeFile(t, userId, "a", "own", 100);
    await storeFile(t, userId, "a", "copied", 200);
    await edit(t, "a", 2);
    await report(as, "a", 2, ["own", "copied"]);
    await edit(t, "b", 3);
    await report(as, "b", 3, ["copied"]);

    await trash(t, "a");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["a"] });

    expect(await file(t, "own")).toMatchObject({ deletedAt: expect.any(Number), storageId: null });
    expect(await file(t, "copied")).toMatchObject({ deletedAt: null, storageId: expect.anything() });
    const user = await t.run((ctx) => ctx.db.get(userId));
    expect(user?.usedBytes).toBe(200);

    // b stops using it later: now it is unused, like any other file.
    await edit(t, "b", 4);
    await report(as, "b", 4, []);
    expect((await file(t, "copied"))?.unreferencedAt).toEqual(expect.any(Number));
  });

  test("a file of another note used only by the purged one becomes unused", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await pushNote(as, "b");
    await storeFile(t, userId, "a", "from-a");
    await edit(t, "a", 2);
    await report(as, "a", 2, []);
    await edit(t, "b", 3);
    await report(as, "b", 3, ["from-a"]);
    await edit(t, "a", 4);
    await report(as, "a", 4, []);
    expect((await file(t, "from-a"))?.unreferencedAt).toBeNull();

    await trash(t, "b");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["b"] });
    expect((await file(t, "from-a"))?.unreferencedAt).toEqual(expect.any(Number));
  });
});

describe("a file purged with its note", () => {
  async function trash(t: T, noteId: string) {
    await t.run(async (ctx) => {
      const note = await ctx.db
        .query("notes")
        .filter((q) => q.eq(q.field("noteId"), noteId))
        .unique();
      await ctx.db.patch(note!._id, { deletedAt: Date.now() });
    });
  }

  test("stays as a tombstone that syncs, so devices let go of their copy", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 100);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await storeFile(t, userId, "a", "own", 100);
    const before = await file(t, "own");

    await trash(t, "a");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["a"] });

    const after = await file(t, "own");
    expect(after).toMatchObject({ deletedAt: expect.any(Number), storageId: null, unreferencedAt: null });
    expect(after).toMatchObject({ name: null, mime: null, width: null, height: null });
    expect(after!.seq).toBeGreaterThan(before!.seq);
    expect(await t.run((ctx) => ctx.storage.get(before!.storageId!))).toBeNull();
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(0);
    // And it reaches devices, which drop their copy on seeing it.
    const batch = await as.query(api.sync.pull, { since: 0 });
    expect(batch!.attachments.find((row) => row.attachmentId === "own")).toMatchObject({
      deletedAt: expect.any(Number),
      name: null,
    });
  });

  test("a locked file's sealed name and key go with it", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 100);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    const sealed = { ct: new ArrayBuffer(8), iv: new ArrayBuffer(12) };
    await storeFile(t, userId, "a", "secret", 100, {
      locked: true,
      name: null,
      mime: null,
      metaSealed: sealed,
      wrappedKey: sealed,
      contentIv: new ArrayBuffer(12),
    });
    await trash(t, "a");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["a"] });
    const after = await file(t, "secret");
    expect(after?.metaSealed).toBeUndefined();
    expect(after?.wrappedKey).toBeUndefined();
    expect(after?.contentIv).toBeUndefined();
  });

  test("a commit naming a file another row holds already is refused, and that file left alone", async () => {
    const t = setup();
    await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    const reserve = (attachmentId: string) =>
      as.mutation(api.attachments.reserve, {
        attachmentId,
        noteId: "a",
        bytes: 100,
        mime: "image/webp",
        name: `${attachmentId}.webp`,
        width: 1,
        height: 1,
        locked: false,
        category: "image",
        sha256: ZEROS_100,
      });
    await reserve("first");
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(100)])));
    const first = await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [{ kind: "attachment.commit", opId: "commit-first", attachmentId: "first", storageId }],
    });
    expect(first.results[0]).toMatchObject({ status: "ok" });

    // The same file named for another: not taken, and the first's file stays.
    await reserve("second");
    const second = await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [{ kind: "attachment.commit", opId: "commit-second", attachmentId: "second", storageId }],
    });
    expect(second.results[0]).toMatchObject({ status: "rejected", reason: "storageInUse" });
    expect(await file(t, "second")).toMatchObject({ status: "reserved" });
    expect(await file(t, "first")).toMatchObject({ status: "committed", storageId });
    expect(await t.run(async (ctx) => (await ctx.storage.get(storageId)) !== null)).toBe(true);
  });

  test("a file another account uploaded is neither taken nor let go of", async () => {
    const t = setup();
    await seedUser(t, AUTH_A);
    await seedUser(t, AUTH_B);
    const as = t.withIdentity({ subject: AUTH_A });
    const other = t.withIdentity({ subject: AUTH_B });
    await pushNote(as, "a");
    await pushNote(other, "b");
    const reserve = (caller: Caller, attachmentId: string, noteId: string, sha256: string) =>
      caller.mutation(api.attachments.reserve, {
        attachmentId,
        noteId,
        bytes: 100,
        mime: "image/webp",
        name: `${attachmentId}.webp`,
        width: 1,
        height: 1,
        locked: false,
        category: "image",
        sha256,
      });
    // B's upload, its id somehow known to A before B's commit arrives.
    const theirs = new Blob([new Uint8Array(100).fill(1)]);
    await reserve(other, "theirs", "b", await hexSha256(theirs));
    const storageId = await t.run((ctx) => ctx.storage.store(theirs));

    await reserve(as, "mine", "a", ZEROS_100);
    const taken = await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [{ kind: "attachment.commit", opId: "commit-mine", attachmentId: "mine", storageId }],
    });
    expect(taken.results[0]).toMatchObject({ status: "rejected", reason: "storageInUse" });
    await as.mutation(api.notes.discardUploads, { storageIds: [storageId] });
    expect(await t.run(async (ctx) => (await ctx.storage.get(storageId)) !== null)).toBe(true);

    // And it is still B's to commit.
    const own = await other.mutation(api.sync.push, {
      deviceId: "device-2",
      ops: [{ kind: "attachment.commit", opId: "commit-theirs", attachmentId: "theirs", storageId }],
    });
    expect(own.results[0]).toMatchObject({ status: "ok" });
  });

  test("an address to upload to is given only with the file's hash, and the word lasts a day", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const userId = await seedUser(t, AUTH_A);
      const as = t.withIdentity({ subject: AUTH_A });
      await pushNote(as, "a");
      const reserve = (sha256?: string) =>
        as.mutation(api.attachments.reserve, {
          attachmentId: "hashed",
          noteId: "a",
          bytes: 100,
          mime: "image/webp",
          name: "hashed.webp",
          width: 1,
          height: 1,
          locked: false,
          category: "image",
          ...(sha256 === undefined ? {} : { sha256 }),
        });
      // A client from before: told to load again, and nothing written, its room included.
      await expect(reserve()).rejects.toThrow(/UPDATE_REQUIRED/);
      await expect(reserve("not a hash")).rejects.toThrow(/UPDATE_REQUIRED/);
      await expect(as.mutation(api.notes.snapshotUploadUrl, {})).rejects.toThrow(/UPDATE_REQUIRED/);
      expect(await file(t, "hashed")).toBeNull();
      expect((await t.run((ctx) => ctx.db.get(userId)))?.reservedBytes).toBe(0);

      expect(await reserve(ZEROS_100)).toMatchObject({ status: "ok" });
      const claims = () => t.run(async (ctx) => (await ctx.db.query("uploadClaims").collect()).length);
      expect(await claims()).toBe(1);
      vi.advanceTimersByTime(CLAIM_TTL_MS + 1);
      await t.mutation(internal.attachments.reapReservations, {});
      expect(await claims()).toBe(0);
      // Past its hour, an upload under it is not taken.
      const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(100)])));
      await reserve(await hexSha256(new Blob(["something else"])));
      const late = await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [{ kind: "attachment.commit", opId: "commit-late", attachmentId: "hashed", storageId }],
      });
      expect(late.results[0]).toMatchObject({ status: "rejected", reason: "storageInUse" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a file sent again after its word ran out is taken under the new word, the old one not reaped yet", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seedUser(t, AUTH_A);
      const as = t.withIdentity({ subject: AUTH_A });
      await pushNote(as, "a");
      const reserve = () =>
        as.mutation(api.attachments.reserve, {
          attachmentId: "again",
          noteId: "a",
          bytes: 100,
          mime: "image/webp",
          name: "again.webp",
          width: 1,
          height: 1,
          locked: false,
          category: "image",
          sha256: ZEROS_100,
        });
      await reserve();
      vi.advanceTimersByTime(CLAIM_TTL_MS + 1);
      await reserve();
      const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(100)])));
      const pushed = await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [{ kind: "attachment.commit", opId: "commit-again", attachmentId: "again", storageId }],
      });
      expect(pushed.results[0]).toMatchObject({ status: "ok" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("one arriving after its note was purged is not kept, and the room it held goes back", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await as.mutation(api.attachments.reserve, {
      attachmentId: "late",
      noteId: "a",
      bytes: 100,
      mime: "image/webp",
      name: "late.webp",
      width: 1,
      height: 1,
      locked: false,
      category: "image",
      sha256: ZEROS_100,
    });
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(100)])));
    await trash(t, "a");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["a"] });

    const pushed = await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [{ kind: "attachment.commit", opId: "commit-late", attachmentId: "late", storageId }],
    });
    expect(pushed.results[0]).toMatchObject({ status: "rejected" });
    const user = await t.run((ctx) => ctx.db.get(userId));
    expect(user).toMatchObject({ usedBytes: 0, reservedBytes: 0 });
    expect(await t.run((ctx) => ctx.storage.get(storageId))).toBeNull();
    expect(await file(t, "late")).toMatchObject({ status: "orphan", deletedAt: expect.any(Number) });
    // The reaper does not give the same room back a second time.
    await t.mutation(internal.attachments.reapReservations, {});
    expect((await t.run((ctx) => ctx.db.get(userId)))?.reservedBytes).toBe(0);
  });

  test("waits for the sweep when another note may show it without having said so yet", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 100);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "old");
    await pushNote(as, "new");
    await storeFile(t, userId, "old", "photo", 100);
    // Pasted into "new": the edit arrived, what it shows has not been reported.
    await edit(t, "new", 3);

    await trash(t, "old");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["old"] });
    const kept = await file(t, "photo");
    expect(kept).toMatchObject({ deletedAt: null, storageId: expect.anything() });
    expect(kept!.unreferencedAt).toBeLessThanOrEqual(Date.now() - UNREFERENCED_GRACE_MS);
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(100);

    // Then "new" reports it: it stays, for that note.
    await report(as, "new", 3, ["photo"]);
    await sweep(t, Date.now() + DAY);
    expect(await file(t, "photo")).toMatchObject({ deletedAt: null, unreferencedAt: null });
  });

  test("and is deleted by the sweep, its bytes given back, once every note has reported without it", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 100);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "old");
    await pushNote(as, "new");
    await storeFile(t, userId, "old", "photo", 100);
    await edit(t, "new", 3);
    await trash(t, "old");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["old"] });

    await report(as, "new", 3, []);
    await sweep(t, Date.now() + DAY);
    expect(await file(t, "photo")).toMatchObject({ deletedAt: expect.any(Number), storageId: null });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(0);
  });

  test("still under way, is released by the reaper as before", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    await t.run((ctx) => ctx.db.patch(userId, { reservedBytes: 50 }));
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await storeFile(t, userId, "a", "uploading", 0, {
      status: "reserved",
      storageId: null,
      reservedBytes: 50,
      expiresAt: Date.now() - 1,
    });

    await trash(t, "a");
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["a"] });
    await t.mutation(internal.attachments.reapReservations, {});
    expect((await t.run((ctx) => ctx.db.get(userId)))?.reservedBytes).toBe(0);
  });

  test("is let go for good once tombstones are old enough, however many there are", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const userId = await seedUser(t, AUTH_A);
      const old = Date.now() - TOMBSTONE_MS - DAY;
      await t.run(async (ctx) => {
        // More than one batch of them.
        for (let i = 0; i < 305; i += 1) {
          await ctx.db.insert("attachments", {
            userId,
            attachmentId: `old-${i}`,
            noteId: "a",
            status: "committed",
            storageId: null,
            reservedBytes: 0,
            bytes: 1,
            mime: null,
            name: null,
            locked: false,
            width: null,
            height: null,
            unreferencedAt: null,
            deletedAt: old,
            expiresAt: null,
            seq: i,
            createdAt: 0,
          });
        }
      });
      await storeFile(t, userId, "a", "just-gone", 100, { storageId: null, deletedAt: Date.now() - DAY });
      await storeFile(t, userId, "a", "live", 100);
      await t.mutation(internal.trash.dropOldTombstones, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const left = await t.run((ctx) => ctx.db.query("attachments").collect());
      expect(left.map((row) => row.attachmentId).sort()).toEqual(["just-gone", "live"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a file for a note locked while it was on its way", () => {
  test("is not kept in plaintext: sent again, it is the encrypted one, and its row says so", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    const base = {
      attachmentId: "late-lock",
      noteId: "a",
      bytes: 100,
      width: 1,
      height: 1,
      category: "image" as const,
      sha256: ZEROS_100,
    };
    await as.mutation(api.attachments.reserve, {
      ...base,
      mime: "image/webp",
      name: "late.webp",
      locked: false,
    });
    // Locked on another device: the lock lets an upload whose reservation
    // had run out go.
    await t.run(async (ctx) => {
      const note = await ctx.db
        .query("notes")
        .filter((q) => q.eq(q.field("noteId"), "a"))
        .unique();
      await ctx.db.patch(note!._id, { locked: true, keyEpoch: 1 });
    });
    const commit = async (opId: string) => {
      const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(100)])));
      const pushed = await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [{ kind: "attachment.commit", opId, attachmentId: "late-lock", storageId }],
      });
      return { storageId, result: pushed.results[0] };
    };

    const plain = await commit("commit-plain");
    // Before: kept, a plaintext file of a locked note.
    expect(plain.result).toMatchObject({ status: "rejected", reason: "reservationExpired" });
    expect(await t.run((ctx) => ctx.storage.get(plain.storageId))).toBeNull();
    expect(await file(t, "late-lock")).toMatchObject({ status: "orphan" });
    expect(await t.run((ctx) => ctx.db.get(userId))).toMatchObject({ reservedBytes: 0 });

    // The device is told the note is locked, and encrypts.
    expect(
      await as.mutation(api.attachments.reserve, {
        ...base,
        mime: "image/webp",
        name: "late.webp",
        locked: false,
      }),
    ).toMatchObject({ status: "rejected", reason: "lockMismatch" });
    const sealed = { ct: new ArrayBuffer(8), iv: new ArrayBuffer(12) };
    await as.mutation(api.attachments.reserve, {
      ...base,
      mime: null,
      name: null,
      locked: true,
      wrappedKey: sealed,
      metaSealed: sealed,
      contentIv: new ArrayBuffer(12),
    });
    const encrypted = await commit("commit-sealed");
    expect(encrypted.result).toMatchObject({ status: "ok" });
    const row = await file(t, "late-lock");
    // Before: the row kept saying plaintext, of what was now ciphertext.
    expect(row).toMatchObject({ status: "committed", locked: true, name: null, mime: null });
    expect(row?.wrappedKey).toBeDefined();
  });
});

describe("the account's storage", () => {
  test("a recount leaves out files deleted since", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 999);
    await storeFile(t, userId, "a", "live", 100);
    await storeFile(t, userId, "a", "swept", 300, { storageId: null, deletedAt: Date.now() });
    expect(await t.mutation(internal.admin.recomputeUsage, { email: `${AUTH_A}@example.com` })).toBe(100);
  });

  test("a recount that could not read everything writes nothing", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 999);
    await t.run(async (ctx) => {
      for (let i = 0; i < 5000; i += 1) {
        await ctx.db.insert("attachments", {
          userId,
          attachmentId: `f${i}`,
          noteId: "a",
          status: "committed",
          storageId: null,
          reservedBytes: 0,
          bytes: 1,
          mime: "image/webp",
          name: null,
          locked: false,
          width: null,
          height: null,
          unreferencedAt: null,
          deletedAt: null,
          expiresAt: null,
          seq: i,
          createdAt: 0,
        });
      }
    });
    expect(await t.mutation(internal.admin.recomputeUsage, { email: `${AUTH_A}@example.com` })).toBeNull();
    expect((await t.run((ctx) => ctx.db.get(userId)))?.usedBytes).toBe(999);
  });

  test("an upload tried again after the reaper let it go does not give its room back twice", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    const reserve = (bytes: number) =>
      as.mutation(api.attachments.reserve, {
        attachmentId: "retry",
        noteId: "a",
        bytes,
        mime: "image/webp",
        name: "retry.webp",
        width: 1,
        height: 1,
        locked: false,
        category: "image",
        sha256: ZEROS_100,
      });
    await reserve(100);
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("attachments")
        .filter((q) => q.eq(q.field("attachmentId"), "retry"))
        .unique();
      await ctx.db.patch(row!._id, { expiresAt: Date.now() - 1 });
    });
    await t.mutation(internal.attachments.reapReservations, {});
    // Someone else's upload holds room meanwhile.
    await t.run((ctx) => ctx.db.patch(userId, { reservedBytes: 300 }));
    await reserve(100);
    expect((await t.run((ctx) => ctx.db.get(userId)))?.reservedBytes).toBe(400);
  });

  test("a file's kind is kept from its reservation, locked files included", async () => {
    const t = setup();
    await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await as.mutation(api.attachments.reserve, {
      attachmentId: "clip",
      noteId: "a",
      bytes: 100,
      mime: null,
      name: null,
      width: null,
      height: null,
      locked: true,
      category: "video",
      sha256: ZEROS_100,
    });
    expect(await file(t, "clip")).toMatchObject({ category: "video" });
  });

  test("is broken down: text, files by kind, the trash, what will be deleted, what is on its way, and the largest", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A, 1_000);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "live");
    await pushNote(as, "binned");
    await t.run(async (ctx) => {
      for (const note of await ctx.db.query("notes").collect()) {
        await ctx.db.patch(note._id, {
          bodyBytes: note.noteId === "live" ? 40 : 7,
          deletedAt: note.noteId === "binned" ? Date.now() : null,
        });
      }
    });
    const now = Date.now();
    await storeFile(t, userId, "live", "photo", 500);
    await storeFile(t, userId, "live", "clip", 300, { mime: "video/mp4" });
    await storeFile(t, userId, "live", "secret", 200, { locked: true, mime: null, name: null, category: "image" });
    await storeFile(t, userId, "live", "old-crop", 60, { unreferencedAt: now - DAY });
    await storeFile(t, userId, "binned", "in-bin", 90);
    await storeFile(t, userId, "live", "uploading", 0, { status: "reserved", storageId: null, reservedBytes: 25 });
    await storeFile(t, userId, "live", "gone", 999, { storageId: null, deletedAt: now });
    await t.run((ctx) =>
      ctx.db.insert("attachmentRefs", { userId, noteId: "live", attachmentId: "photo" }),
    );

    const usage = await as.query(api.usage.breakdown, {});
    expect(usage).toMatchObject({
      usedBytes: 1_000,
      bodies: { live: 40, trashed: 7 },
      files: { image: 700, video: 300, other: 0, locked: 0 },
      trashedFiles: 90,
      unused: { bytes: 60, count: 1, nextDeleteAt: now - DAY + UNREFERENCED_GRACE_MS },
      uploading: 25,
      recomputedBytes: 40 + 7 + 500 + 300 + 200 + 60 + 90,
      truncated: false,
    });
    expect(usage.largest.map((row) => row.attachmentId)).toEqual(["photo", "clip", "secret", "in-bin", "old-crop"]);
    expect(usage.largest[0]).toMatchObject({ name: "photo.webp", mime: "image/webp", usedBy: ["live"] });
    // A locked file's name and type stay for the device to read.
    expect(usage.largest[2]).toMatchObject({ locked: true, name: null, mime: null, kind: "image" });
    expect(usage.largest[3]).toMatchObject({ trashed: true });
    expect(usage.largest[4]).toMatchObject({ unused: true });
  });

  test("counts a locked file from before kinds were kept apart, not as some other kind of file", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "a");
    await storeFile(t, userId, "a", "old-locked", 300, { locked: true, mime: null, name: null });
    await storeFile(t, userId, "a", "new-locked", 200, { locked: true, mime: null, name: null, category: "video" });
    const usage = await as.query(api.usage.breakdown, {});
    expect(usage.files).toEqual({ image: 0, video: 200, other: 0, locked: 300 });
    expect(usage.largest[0]).toMatchObject({ attachmentId: "old-locked", kind: "locked" });
  });

  test("counts a note in a folder put in the trash as in the trash, and a file another note shows as not", async () => {
    const t = setup();
    const userId = await seedUser(t, AUTH_A);
    const as = t.withIdentity({ subject: AUTH_A });
    await pushNote(as, "filed");
    await pushNote(as, "binned");
    await pushNote(as, "live");
    await t.run(async (ctx) => {
      const at = { t: 0, d: "d" };
      await ctx.db.insert("folders", {
        userId,
        folderId: "work",
        parentId: null,
        name: "仕事",
        icon: null,
        sortKey: "a",
        locked: false,
        system: null,
        deletedAt: Date.now(),
        purged: false,
        ts: { name: at, place: at, trash: at, lock: at },
        deviceId: "d",
        seq: 1,
      });
      for (const note of await ctx.db.query("notes").collect()) {
        await ctx.db.patch(note._id, {
          bodyBytes: 10,
          folderId: note.noteId === "filed" ? "work" : note.folderId,
          deletedAt: note.noteId === "binned" ? Date.now() : null,
        });
      }
    });
    await storeFile(t, userId, "filed", "in-folder", 100);
    await storeFile(t, userId, "binned", "shared", 200);
    await t.run(async (ctx) => {
      await ctx.db.insert("attachmentRefs", { userId, noteId: "binned", attachmentId: "shared" });
      await ctx.db.insert("attachmentRefs", { userId, noteId: "live", attachmentId: "shared" });
    });

    const usage = await as.query(api.usage.breakdown, {});
    expect(usage.bodies).toEqual({ live: 10, trashed: 20 });
    expect(usage.files.locked).toBe(0);
    // Emptying the trash frees the folder's file, not the one "live" shows.
    expect(usage.trashedFiles).toBe(100);
    expect(usage.files.image).toBe(200);
    expect(usage.largest.find((row) => row.attachmentId === "shared")).toMatchObject({ trashed: false });
  });
});

describe("the weekly look over stored files", () => {
  test("goes on past the first page of files, a page at a time, and deletes every file nothing points at", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seedUser(t, AUTH_A);
      // More files than one page (200) holds, none of them any row's.
      await t.run(async (ctx) => {
        for (let i = 0; i < 201; i += 1) await ctx.storage.store(new Blob([new Uint8Array([i])]));
      });
      // Old enough not to be an upload whose row is still to come.
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      await t.mutation(internal.attachments.reconcileStorage, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const left = await t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).length);
      expect(left).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the hourly look over uploads", () => {
  test("deletes an upload no row took once no write can take it, and leaves younger ones and those taken", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const userId = await seedUser(t, AUTH_A);
      const [unused, taken] = await t.run(async (ctx) => [
        await ctx.storage.store(new Blob([new Uint8Array([1])])),
        await ctx.storage.store(new Blob([new Uint8Array([2])])),
      ]);
      await t.run(async (ctx) => {
        await ctx.db.insert("attachments", {
          userId,
          attachmentId: "a1",
          noteId: "n1",
          status: "committed",
          storageId: taken,
          reservedBytes: 0,
          bytes: 1,
          mime: "image/png",
          name: "a.png",
          locked: false,
          width: 1,
          height: 1,
          unreferencedAt: null,
          deletedAt: null,
          expiresAt: null,
          seq: 1,
          createdAt: Date.now(),
        });
      });
      // An hour short of the day its word holds for: a write could still take it.
      vi.setSystemTime(Date.now() + CLAIM_TTL_MS - 60 * 60 * 1000);
      const young = await t.run(async (ctx) => ctx.storage.store(new Blob([new Uint8Array([3])])));
      await t.mutation(internal.attachments.sweepUnclaimedUploads, {});
      expect(await t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).length)).toBe(3);

      // Past it: before, it stayed until the weekly look, up to a week on.
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      await t.mutation(internal.attachments.sweepUnclaimedUploads, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const left = await t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).map((f) => f._id));
      expect(left.sort()).toEqual([taken, young].sort());
      expect(left).not.toContain(unused);
    } finally {
      vi.useRealTimers();
    }
  });
});
