import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { UNREFERENCED_GRACE_MS } from "./lib/constants";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const AUTH_A = "authuser_a";
const DAY = 24 * 60 * 60 * 1000;

// getUser only accepts tokens minted by this deployment (see sync.test.ts).
process.env.CONVEX_SITE_URL = "https://convex.test";

function setup() {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  return t;
}

async function signedIn(t: ReturnType<typeof setup>) {
  await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId: AUTH_A,
      email: `${AUTH_A}@example.com`,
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
  return t.withIdentity({ subject: AUTH_A });
}

const stamp = (t: number, d = "device-1") => ({ t, d });

const noteOp = (opId: string, noteId: string) => ({
  kind: "note" as const,
  opId,
  noteId,
  create: { noteKind: "note" as const, folderId: null, sortKey: "m" },
});

const folderOp = (opId: string, folderId: string, parentId: string | null = null) => ({
  kind: "folder" as const,
  opId,
  folderId,
  create: { parentId, sortKey: "m", system: null },
});

const trashNote = (
  opId: string,
  noteId: string,
  deletedAt: number | null,
  ts: { t: number; d: string },
) => ({
  kind: "note" as const,
  opId,
  noteId,
  trash: { deletedAt, ts },
});

describe("purging a note whose words went into another (a quick note tab put into another)", () => {
  const update = (opId: string, noteId: string) => ({
    kind: "update" as const,
    opId,
    noteId,
    keyEpoch: 0,
    payload: new Uint8Array([1, 2, 3, 4]).buffer,
  });

  /** A note written in by device-1 (seq of the note, then its edit), and trashed by it. */
  async function writtenThenTrashed(as: Awaited<ReturnType<typeof signedIn>>) {
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [update("u1", "quick-tab-n1")] });
    const through = (await as.query(api.sync.pull, { since: 0 }))!.updates.at(-1)!.seq;
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr", "quick-tab-n1", 3000, stamp(3000))],
    });
    return through;
  }

  const purged = (t: ReturnType<typeof setup>) =>
    t.run(async (ctx) => (await ctx.db.query("notes").first())!.purged);

  test("written in by another device past what the asking one had: kept, and named", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);
    await as.mutation(api.sync.push, { deviceId: "device-2", ops: [update("u2", "quick-tab-n1")] });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["quick-tab-n1"]);
    expect(result.left).toEqual([]);
    expect(await purged(t)).toBe(false);
  });

  test("written in past it only by the asking device: purged", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [update("u2", "quick-tab-n1")] });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual([]);
    expect(await purged(t)).toBe(true);
  });

  test("written in by another device only before what the asking one had: purged", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });
    await as.mutation(api.sync.push, { deviceId: "device-2", ops: [update("u1", "quick-tab-n1")] });
    const through = (await as.query(api.sync.pull, { since: 0 }))!.updates.at(-1)!.seq;
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr", "quick-tab-n1", 3000, stamp(3000))],
    });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual([]);
    expect(await purged(t)).toBe(true);
  });

  test("its edits folded into a snapshot past what the asking device had: kept, and named", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);
    await t.run(async (ctx) => {
      const note = (await ctx.db.query("notes").first())!;
      await ctx.db.patch(note._id, { snapshotSeq: through + 5 });
    });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["quick-tab-n1"]);
    expect(result.left).toEqual([]);
    expect(await purged(t)).toBe(false);
  });

  test("purged so: its tombstone says why, and a pull says so", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);

    await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    const pulled = (await as.query(api.sync.pull, { since: 0, mergeAware: true }))!;
    expect(pulled.notes.find((n) => n.noteId === "quick-tab-n1")).toMatchObject({
      purged: true,
      purgedFor: "merge",
    });
  });

  test("taken out of the trash meanwhile: kept, and named", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);
    await as.mutation(api.sync.push, {
      deviceId: "device-2",
      ops: [trashNote("re", "quick-tab-n1", null, stamp(4000, "device-2"))],
    });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["quick-tab-n1"]);
    expect(result.left).toEqual([]);
    expect(await purged(t)).toBe(false);
  });

  test("more than one round's worth: one round, the rest answered for the device to ask again", async () => {
    const t = setup();
    const as = await signedIn(t);
    const ids = Array.from({ length: 45 }, (_, i) => `quick-tab-n${i}`);
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: ids.map((id, i) => noteOp(`c${i}`, id)),
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: ids.map((id, i) => trashNote(`tr${i}`, id, 3000, stamp(3000))),
    });
    const through = (await as.query(api.sync.pull, { since: 0 }))!.headSeq;

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ids,
      trashedAt: Object.fromEntries(ids.map((id) => [id, stamp(3000)])),
      seen: Object.fromEntries(ids.map((id) => [id, { through, deviceId: "device-1" }])),
    });
    expect(result.complete).toBe(false);
    expect(result.left.length).toBeGreaterThan(0);
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(0);
    const notes = await t.run((ctx) => ctx.db.query("notes").collect());
    const gone = notes.filter((n) => n.purged).map((n) => n.noteId);
    expect([...gone, ...result.left].sort()).toEqual([...ids].sort());
    expect(gone.length + result.left.length).toBe(ids.length);
  });

  test("asked so, a note that is not a quick note's tab: kept, never purged as one put into another", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "plain-note")] });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr", "plain-note", 3000, stamp(3000))],
    });
    const through = (await as.query(api.sync.pull, { since: 0 }))!.headSeq;
    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["plain-note"],
      trashedAt: { "plain-note": stamp(3000) },
      seen: { "plain-note": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["plain-note"]);
    expect(await purged(t)).toBe(false);
  });

  test("written in past it by another device in large edits: kept, read no further than the first", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    registerRateLimiter(t);
    const as = await signedIn(t);
    await t.run(async (ctx) => {
      const user = (await ctx.db.query("users").first())!;
      await ctx.db.patch(user._id, { quotaBytes: 100_000_000 });
    });
    const through = await writtenThenTrashed(as);
    const big = (opId: string) => ({ ...update(opId, "quick-tab-n1"), payload: new Uint8Array(895_000).buffer });
    for (let i = 0; i < 19; i += 4) {
      const ops = [];
      for (let j = i; j < Math.min(i + 4, 19); j += 1) ops.push(big(`big${j}`));
      const sent = await as.mutation(api.sync.push, { deviceId: "device-2", ops, mergeAware: true });
      expect(sent.results.every((r: { status: string }) => r.status === "ok")).toBe(true);
    }
    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["quick-tab-n1"]);
  }, 60_000);

  test("asked so, a note given with nothing said of it: kept, and named", async () => {
    const t = setup();
    const as = await signedIn(t);
    const through = await writtenThenTrashed(as);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c2", "n2")] });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr2", "n2", 3000, stamp(3000))],
    });

    const result = await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1", "n2"],
      trashedAt: { "quick-tab-n1": stamp(3000), n2: stamp(3000) },
      seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
    });
    expect(result.kept).toEqual(["n2"]);
    expect(result.left).toEqual([]);
    const notes = await t.run((ctx) => ctx.db.query("notes").collect());
    expect(Object.fromEntries(notes.map((n) => [n.noteId, n.purged]))).toEqual({
      "quick-tab-n1": true,
      n2: false,
    });
  });

  describe("a client from before such tabs were kept (mergeAware left out)", () => {
    /** n1 written in and trashed, a file of it on its way up, then purged so; n2 made after. */
    async function mergedAway(t: ReturnType<typeof setup>, as: Awaited<ReturnType<typeof signedIn>>) {
      const through = await writtenThenTrashed(as);
      const storageId = await t.run(async (ctx) => {
        const user = (await ctx.db.query("users").first())!;
        const storageId = await ctx.storage.store(new Blob([new Uint8Array(10)]));
        await ctx.db.insert("attachments", {
          userId: user._id,
          attachmentId: "on-its-way",
          noteId: "quick-tab-n1",
          status: "reserved",
          storageId: null,
          reservedBytes: 10,
          bytes: 10,
          mime: "image/webp",
          name: "photo.webp",
          locked: false,
          width: 1,
          height: 1,
          unreferencedAt: null,
          deletedAt: null,
          expiresAt: Date.now() + DAY,
          seq: 1,
          createdAt: 0,
        });
        return storageId;
      });
      await as.mutation(api.trash.purge, {
        folderIds: [],
        noteIds: ["quick-tab-n1"],
        trashedAt: { "quick-tab-n1": stamp(3000) },
        seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
      });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c2", "n2")] });
      const tomb = await t.run(async (ctx) =>
        (await ctx.db.query("notes").collect()).find((n) => n.noteId === "quick-tab-n1")!,
      );
      expect(tomb.purgedFor).toBe("merge");
      return { tomb, storageId };
    }

    test("its pull is held just before the deletion, told it is caught up: asked again, the same", async () => {
      const t = setup();
      const as = await signedIn(t);
      const { tomb } = await mergedAway(t, as);

      const first = (await as.query(api.sync.pull, { since: 0, deviceId: "device-2" }))!;
      expect(first.cursor).toBe(tomb.seq - 1);
      expect(first.complete).toBe(true);
      expect(first.notes.map((n) => n.noteId)).toEqual([]);
      const again = (await as.query(api.sync.pull, { since: first.cursor, deviceId: "device-2" }))!;
      expect(again.cursor).toBe(first.cursor);
      expect(again.complete).toBe(true);
      expect(again.notes).toEqual([]);

      // A client that keeps such tabs: given the deletion, and what came after.
      const aware = (await as.query(api.sync.pull, {
        since: first.cursor,
        deviceId: "device-2",
        mergeAware: true,
      }))!;
      expect(aware.notes.map((n) => [n.noteId, n.purgedFor])).toEqual([
        ["quick-tab-n1", "merge"],
        ["n2", undefined],
      ]);
      expect(aware.complete).toBe(true);
    });

    test("an edit it sends to the tab is refused as too large (set aside, kept); a file, thrown on (kept)", async () => {
      const t = setup();
      const as = await signedIn(t);
      const { storageId } = await mergedAway(t, as);
      const commit = {
        kind: "attachment.commit" as const,
        opId: "commit",
        attachmentId: "on-its-way",
        storageId,
      };

      const edit = await as.mutation(api.sync.push, {
        deviceId: "device-2",
        ops: [update("late", "quick-tab-n1"), update("other", "n2")],
      });
      expect(edit.results.map((r) => (r.status === "rejected" ? r.reason : r.status))).toEqual([
        "tooLarge",
        "ok",
      ]);
      await expect(
        as.mutation(api.sync.push, { deviceId: "device-2", ops: [commit] }),
      ).rejects.toThrow(/UPDATE_APP/);
      const reserve = {
        attachmentId: "pasted-later",
        noteId: "quick-tab-n1",
        bytes: 10,
        mime: "image/webp",
        name: "photo.webp",
        width: 1,
        height: 1,
        locked: false,
        category: "image" as const,
      };
      await expect(as.mutation(api.attachments.reserve, reserve)).rejects.toThrow(/UPDATE_APP/);

      const aware = await as.mutation(api.sync.push, {
        deviceId: "device-2",
        ops: [update("late", "quick-tab-n1"), commit],
        mergeAware: true,
      });
      expect(aware.results.map((r) => (r.status === "rejected" ? r.reason : r.status))).toEqual([
        "purged",
        "unknownAttachment",
      ]);
      expect(
        await as.mutation(api.attachments.reserve, { ...reserve, mergeAware: true }),
      ).toMatchObject({ status: "rejected", reason: "unknownNote" });
    });

    test("with nothing just before the deletion (no file on its way): held there, told it is caught up", async () => {
      const t = setup();
      const as = await signedIn(t);
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c0", "n0")] });
      const through = await writtenThenTrashed(as);
      await as.mutation(api.trash.purge, {
        folderIds: [],
        noteIds: ["quick-tab-n1"],
        trashedAt: { "quick-tab-n1": stamp(3000) },
        seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
      });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c2", "n2")] });
      const tomb = await t.run(async (ctx) =>
        (await ctx.db.query("notes").collect()).find((n) => n.noteId === "quick-tab-n1")!,
      );
      for (const limit of [undefined, 1]) {
        let since = 0;
        let rounds = 0;
        for (;;) {
          const page = (await as.query(api.sync.pull, { since, limit, deviceId: "device-2" }))!;
          rounds += 1;
          expect(page.notes.every((n) => n.seq < tomb.seq)).toBe(true);
          // Asked again from where it is only while it is not caught up.
          if (page.complete && page.cursor === since) break;
          expect(page.cursor > since || page.complete).toBe(true);
          if (page.complete) {
            since = page.cursor;
            continue;
          }
          expect(page.cursor).toBeGreaterThan(since);
          since = page.cursor;
          expect(rounds).toBeLessThan(20);
        }
        expect(since).toBe(tomb.seq - 1);
      }
    });

    test("paged from the start a row at a time: held at the same place, nothing past it", async () => {
      const t = setup();
      const as = await signedIn(t);
      const { tomb } = await mergedAway(t, as);
      let since = 0;
      const seen: string[] = [];
      for (let round = 0; round < 50; round += 1) {
        const page = (await as.query(api.sync.pull, { since, limit: 1, deviceId: "device-2" }))!;
        seen.push(...page.notes.map((n) => `${n.noteId}@${n.seq}`));
        if (page.complete && page.cursor === since) break;
        since = page.cursor;
      }
      expect(since).toBe(tomb.seq - 1);
      expect(seen.every((s) => Number(s.split("@")[1]) < tomb.seq)).toBe(true);
    });

    test("a tab deleted for good otherwise (emptied from the trash): as before", async () => {
      const t = setup();
      const as = await signedIn(t);
      await writtenThenTrashed(as);
      await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["quick-tab-n1"] });
      const result = await as.mutation(api.sync.push, {
        deviceId: "device-2",
        ops: [update("late", "quick-tab-n1")],
      });
      expect(result.results[0]).toMatchObject({ status: "rejected", reason: "purged" });
      const pulled = (await as.query(api.sync.pull, { since: 0 }))!;
      expect(pulled.notes.find((n) => n.noteId === "quick-tab-n1")?.purged).toBe(true);
    });
  });

  describe("a file of the tab, shown now by the one it went into", () => {
    /** The tab n1 with a file of its own, its edits written; then put into n2 (written in, on the server), and trashed. */
    async function merged(t: ReturnType<typeof setup>, as: Awaited<ReturnType<typeof signedIn>>) {
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1"), noteOp("c2", "n2")] });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [update("u1", "quick-tab-n1")] });
      await t.run(async (ctx) => {
        const user = (await ctx.db.query("users").first())!;
        const storageId = await ctx.storage.store(new Blob([new Uint8Array(10)]));
        await ctx.db.insert("attachments", {
          userId: user._id,
          attachmentId: "photo",
          noteId: "quick-tab-n1",
          status: "committed",
          storageId,
          reservedBytes: 0,
          bytes: 10,
          mime: "image/webp",
          name: "photo.webp",
          locked: false,
          width: 1,
          height: 1,
          unreferencedAt: null,
          deletedAt: null,
          expiresAt: null,
          seq: 1,
          createdAt: 0,
        });
      });
      // Every note's files told, as they were before the merge.
      for (const noteId of ["quick-tab-n1", "n2"]) {
        const note = await t.run(async (ctx) =>
          (await ctx.db.query("notes").collect()).find((n) => n.noteId === noteId)!,
        );
        await as.mutation(api.attachments.reportRefs, {
          noteId,
          throughSeq: note.lastUpdateSeq,
          refs: noteId === "quick-tab-n1" ? ["photo"] : [],
        });
      }
      // Put into n2: its edit on the server, its files not told yet.
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [update("u2", "n2")] });
      const through = (await as.query(api.sync.pull, { since: 0 }))!.updates.find(
        (u) => u.noteId === "quick-tab-n1",
      )!.seq;
      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [trashNote("tr", "quick-tab-n1", 3000, stamp(3000))],
      });
      return through;
    }

    const photo = (t: ReturnType<typeof setup>) =>
      t.run(async (ctx) =>
        (await ctx.db.query("attachments").collect()).find((a) => a.attachmentId === "photo")!,
      );
    const purge = (as: Awaited<ReturnType<typeof signedIn>>, through: number) =>
      as.mutation(api.trash.purge, {
        folderIds: [],
        noteIds: ["quick-tab-n1"],
        trashedAt: { "quick-tab-n1": stamp(3000) },
        seen: { "quick-tab-n1": { through, deviceId: "device-1" } },
      });

    test("the one it went into not told yet: the file stays", async () => {
      const t = setup();
      const as = await signedIn(t);
      const through = await merged(t, as);
      await purge(as, through);
      expect(await purged(t)).toBe(true);
      const file = await photo(t);
      expect(file.deletedAt).toBeNull();
      expect(file.storageId).not.toBeNull();
    });

    test("the one it went into told it shows it: the file stays, in use", async () => {
      const t = setup();
      const as = await signedIn(t);
      const through = await merged(t, as);
      const n2 = await t.run(async (ctx) =>
        (await ctx.db.query("notes").collect()).find((n) => n.noteId === "n2")!,
      );
      await as.mutation(api.attachments.reportRefs, {
        noteId: "n2",
        throughSeq: n2.lastUpdateSeq,
        refs: ["photo"],
      });
      await purge(as, through);
      const file = await photo(t);
      expect(file.deletedAt).toBeNull();
      expect(file.unreferencedAt).toBeNull();
    });

    test("shown by nothing, every note told: kept for the grace a file just unused has, then swept", async () => {
      const t = setup();
      const as = await signedIn(t);
      const through = await merged(t, as);
      const n2 = await t.run(async (ctx) =>
        (await ctx.db.query("notes").collect()).find((n) => n.noteId === "n2")!,
      );
      await as.mutation(api.attachments.reportRefs, {
        noteId: "n2",
        throughSeq: n2.lastUpdateSeq,
        refs: [],
      });
      const before = Date.now();
      await purge(as, through);
      expect(await purged(t)).toBe(true);
      const file = await photo(t);
      expect(file.deletedAt).toBeNull();
      expect(file.storageId).not.toBeNull();
      expect(file.unreferencedAt).toBeGreaterThanOrEqual(before);

      await t.mutation(internal.attachments.sweepUnreferenced, { now: Date.now() + DAY });
      expect((await photo(t)).deletedAt).toBeNull();
      await t.mutation(internal.attachments.sweepUnreferenced, {
        now: Date.now() + UNREFERENCED_GRACE_MS + DAY,
      });
      expect((await photo(t)).deletedAt).not.toBeNull();
    });
  });

  test("asked without it, as older clients do: purged as before, whoever wrote in it", async () => {
    const t = setup();
    const as = await signedIn(t);
    await writtenThenTrashed(as);
    await as.mutation(api.sync.push, { deviceId: "device-2", ops: [update("u2", "quick-tab-n1")] });

    await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
    });
    expect(await purged(t)).toBe(true);
    const pulled = (await as.query(api.sync.pull, { since: 0 }))!;
    expect(pulled.notes.find((n) => n.noteId === "quick-tab-n1")!.purgedFor).toBeUndefined();
  });
});

describe("purging from the trash", () => {
  test("leaves alone a note taken out of the trash on another device meanwhile", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr", "quick-tab-n1", 3000, stamp(3000))],
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-2",
      ops: [trashNote("re", "quick-tab-n1", null, stamp(4000, "device-2"))],
    });

    // This device has not heard of the restore, and empties its trash.
    await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(3000) },
    });
    // Nor does an older client that sends no stamps purge it.
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["quick-tab-n1"] });

    const note = await t.run(async (ctx) => ctx.db.query("notes").first());
    expect(note!.purged).toBe(false);
  });

  test("leaves alone a folder taken out of the trash, and what is in it", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [
        folderOp("a", "f1"),
        { ...noteOp("b", "quick-tab-n1"), create: { noteKind: "note", folderId: "f1", sortKey: "m" } },
      ],
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [
        { kind: "folder", opId: "tr", folderId: "f1", trash: { deletedAt: 3000, ts: stamp(3000) } },
      ],
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-2",
      ops: [
        {
          kind: "folder",
          opId: "re",
          folderId: "f1",
          trash: { deletedAt: null, ts: stamp(4000, "device-2") },
        },
      ],
    });

    await as.mutation(api.trash.purge, {
      folderIds: ["f1"],
      noteIds: [],
      trashedAt: { f1: stamp(3000) },
    });

    const folder = await t.run(async (ctx) => ctx.db.query("folders").first());
    const note = await t.run(async (ctx) => ctx.db.query("notes").first());
    expect(folder!.purged).toBe(false);
    expect(note!.purged).toBe(false);
  });

  test("still purges what this device has just put in the trash, before that has arrived", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });

    await as.mutation(api.trash.purge, {
      folderIds: [],
      noteIds: ["quick-tab-n1"],
      trashedAt: { "quick-tab-n1": stamp(5000) },
    });

    const note = await t.run(async (ctx) => ctx.db.query("notes").first());
    expect(note!.purged).toBe(true);
  });
});

describe("tombstones", () => {
  test("of a note are kept from its purge, however long before it was last edited", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });
    await t.run(async (ctx) => {
      const note = await ctx.db.query("notes").first();
      await ctx.db.patch(note!._id, { updatedAt: Date.now() - 100 * DAY });
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [trashNote("tr", "quick-tab-n1", 3000, stamp(3000))],
    });
    await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["quick-tab-n1"] });

    await t.mutation(internal.trash.dropOldTombstones, {});
    expect(await t.run(async (ctx) => ctx.db.query("notes").collect())).toHaveLength(1);

    await t.run(async (ctx) => {
      const note = await ctx.db.query("notes").first();
      await ctx.db.patch(note!._id, { purgedAt: Date.now() - 91 * DAY });
    });
    await t.mutation(internal.trash.dropOldTombstones, {});
    expect(await t.run(async (ctx) => ctx.db.query("notes").collect())).toHaveLength(0);
  });

  test("of a folder purged with its parent are kept as long as the parent's", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [folderOp("a", "parent"), folderOp("b", "child", "parent")],
    });
    await as.mutation(api.sync.push, {
      deviceId: "device-1",
      ops: [
        {
          kind: "folder",
          opId: "tr",
          folderId: "parent",
          trash: { deletedAt: Date.now(), ts: stamp(3000) },
        },
      ],
    });
    await as.mutation(api.trash.purge, { folderIds: ["parent"], noteIds: [] });

    await t.mutation(internal.trash.dropOldTombstones, {});
    const left = await t.run(async (ctx) => ctx.db.query("folders").collect());
    expect(left.map((f) => [f.folderId, f.purged]).sort()).toEqual([
      ["child", true],
      ["parent", true],
    ]);
  });

  test("from before purges were dated are kept the whole time from when first seen", async () => {
    const t = setup();
    const as = await signedIn(t);
    await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "quick-tab-n1")] });
    await t.run(async (ctx) => {
      const note = await ctx.db.query("notes").first();
      await ctx.db.patch(note!._id, { purged: true, deletedAt: 1, updatedAt: 1 });
    });

    await t.mutation(internal.trash.dropOldTombstones, {});
    const note = await t.run(async (ctx) => ctx.db.query("notes").first());
    expect(note!.purgedAt).toBeGreaterThan(Date.now() - DAY);
  });
});

describe("trash past its time", () => {
  test("is purged for everyone, however much of someone else's longer-kept trash comes first", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const as = await signedIn(t);
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [noteOp("c", "model")] });
      await t.run(async (ctx) => {
        const model = (await ctx.db.query("notes").first())!;
        const { _id, _creationTime, ...fields } = model;
        void _id;
        void _creationTime;
        // Someone who keeps their trash 90 days: more than a page of it, the oldest of all.
        await ctx.db.patch(model.userId, {
          settings: { ...(await ctx.db.get(model.userId))!.settings, trashRetentionDays: 90 },
        });
        for (let i = 0; i < 250; i += 1) {
          await ctx.db.insert("notes", {
            ...fields,
            noteId: `kept-${i}`,
            deletedAt: Date.now() - 40 * DAY - i,
          });
        }
        // Someone who keeps it 7 days, with one note trashed 10 days ago.
        const other = await ctx.db.insert("users", {
          authId: "authuser_b",
          email: "b@example.com",
          role: "user",
          quotaBytes: 10_000_000,
          usedBytes: 0,
          reservedBytes: 0,
          settings: {
            theme: "system",
            trashRetentionDays: 7,
            autoLockMinutes: 5,
            prefetchBodies: true,
          },
          createdAt: Date.now(),
        });
        await ctx.db.insert("notes", {
          ...fields,
          userId: other,
          noteId: "due",
          deletedAt: Date.now() - 10 * DAY,
        });
      });

      await t.mutation(internal.trash.purgeExpired, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const notes = await t.run(async (ctx) => ctx.db.query("notes").collect());
      expect(notes.find((n) => n.noteId === "due")!.purged).toBe(true);
      expect(notes.filter((n) => n.noteId.startsWith("kept-") && n.purged)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("emptying a folder with many notes", () => {
  test("reaches the notes past the first 500 rows, gone ones among them, before the folder goes", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const as = await signedIn(t);
      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [
          folderOp("a", "f1"),
          { ...noteOp("b", "live"), create: { noteKind: "note", folderId: "f1", sortKey: "m" } },
        ],
      });
      // Notes long gone from the folder (purged, kept as tombstones), filed
      // before the live one in the folder's index: every row of them was
      // read, and the live one, past the first 500, never was.
      await t.run(async (ctx) => {
        const live = (await ctx.db.query("notes").first())!;
        const { _id, _creationTime: made, ...row } = live;
        void made;
        await ctx.db.delete(_id);
        for (let index = 0; index < 520; index += 1) {
          await ctx.db.insert("notes", { ...row, noteId: `gone-${index}`, purged: true, purgedAt: Date.now() });
        }
        await ctx.db.insert("notes", row);
      });
      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [{ kind: "folder", opId: "tr", folderId: "f1", trash: { deletedAt: 3000, ts: stamp(3000) } }],
      });

      await as.mutation(api.trash.purge, { folderIds: ["f1"], noteIds: [], trashedAt: { f1: stamp(3000) } });
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const live = await t.run(async (ctx) =>
        ctx.db
          .query("notes")
          .filter((q) => q.eq(q.field("noteId"), "live"))
          .unique(),
      );
      const folder = await t.run(async (ctx) => ctx.db.query("folders").first());
      expect(folder!.purged).toBe(true);
      // Before: still a note, in a folder gone for good, back in every list.
      expect(live!.purged).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("emptying a large or tangled folder", () => {
  const trashFolder = (folderId: string) => ({
    kind: "folder" as const,
    opId: `tr-${folderId}`,
    folderId,
    trash: { deletedAt: 3000, ts: stamp(3000) },
  });
  const scheduled = (t: ReturnType<typeof setup>) =>
    t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) => job.state.kind === "pending",
      ),
    );

  test("with more folders right under it than one round reads, goes a part at a time to the end", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const as = await signedIn(t);
      const children = Array.from({ length: 600 }, (_, i) => folderOp(`c${i}`, `child-${i}`, "root"));
      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [folderOp("r", "root"), ...children.slice(0, 300)],
      });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: children.slice(300) });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [trashFolder("root")] });

      await as.mutation(api.trash.purge, { folderIds: ["root"], noteIds: [], trashedAt: { root: stamp(3000) } });
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const folders = await t.run(async (ctx) => ctx.db.query("folders").collect());
      // Before: nothing went, and the purge rescheduled itself for ever.
      expect(folders.filter((f) => !f.purged)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("made inside each other still goes, as it always has", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const as = await signedIn(t);
      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [folderOp("a", "a", "b"), folderOp("b", "b", "a")],
      });
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [trashFolder("a")] });

      await as.mutation(api.trash.purge, { folderIds: ["a"], noteIds: [], trashedAt: { a: stamp(3000) } });
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const folders = await t.run(async (ctx) => ctx.db.query("folders").collect());
      expect(folders.map((f) => f.purged)).toEqual([true, true]);
      expect(await scheduled(t)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("deeper than any round reaches stops, rather than going on for ever, and the daily run too", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const as = await signedIn(t);
      await as.mutation(api.sync.push, { deviceId: "device-1", ops: [folderOp("r", "level-0")] });
      // Made directly, for speed: a chain of folders, each inside the one before.
      await t.run(async (ctx) => {
        const top = (await ctx.db.query("folders").first())!;
        const { _id, _creationTime, ...row } = top;
        void _id;
        void _creationTime;
        await ctx.db.patch(top._id, { deletedAt: 3000, ts: { ...top.ts, trash: stamp(3000) } });
        for (let level = 1; level <= 2100; level += 1) {
          await ctx.db.insert("folders", { ...row, folderId: `level-${level}`, parentId: `level-${level - 1}` });
        }
      });

      await as.mutation(api.trash.purge, { folderIds: ["level-0"], noteIds: [], trashedAt: { "level-0": stamp(3000) } });
      // Before: it rescheduled itself for ever, and this threw.
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await scheduled(t)).toHaveLength(0);

      await t.run(async (ctx) => {
        const top = await ctx.db.query("folders").filter((q) => q.eq(q.field("folderId"), "level-0")).unique();
        await ctx.db.patch(top!._id, { deletedAt: 1 });
      });
      await t.mutation(internal.trash.purgeExpired, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await scheduled(t)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);
});
