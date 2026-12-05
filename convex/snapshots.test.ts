import { convexTest } from "convex-test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { getBodies } from "./notes";
import { pull } from "./sync";

const modules = import.meta.glob("./**/*.ts");
process.env.CONVEX_SITE_URL = "https://convex.test";

const AUTH = "authuser_snapshots";
const KB = 1024;
type Handler = { _handler: (ctx: unknown, args: unknown) => Promise<unknown> };

async function signedIn() {
  const t = convexTest({ schema, modules, transactionLimits: true });
  registerRateLimiter(t);
  const userId = await t.run(async (ctx) =>
    ctx.db.insert("users", {
      authId: AUTH,
      email: "snapshots@example.com",
      role: "user",
      quotaBytes: 100_000_000,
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
  return { t, userId, as: t.withIdentity({ subject: AUTH }) };
}

type Caller = Awaited<ReturnType<typeof signedIn>>["as"];

async function noteWithSnapshot(as: Caller, noteId: string, bytes: number) {
  await as.mutation(api.sync.push, {
    deviceId: "device-1",
    ops: [
      {
        kind: "note",
        opId: `c-${noteId}`,
        noteId,
        create: { noteKind: "note", folderId: null, sortKey: "m" },
      },
    ],
  });
  const out = await as.mutation(api.notes.compact, {
    noteId,
    keyEpoch: 0,
    coversThroughSeq: 0,
    size: 0,
    payload: new ArrayBuffer(bytes),
  });
  expect(out.status).toBe("ok");
}

/** What a call read, and what it gave back. */
const measure = (as: Caller, fn: unknown, args: unknown) =>
  as.run(async (ctx) => {
    const out = await (fn as Handler)._handler(ctx, args);
    const metrics = await ctx.meta.getTransactionMetrics();
    return { read: metrics.bytesRead.used, out };
  });

describe("a note's snapshot", () => {
  test("is sent as a header by a pull without its bytes being read, and its bytes read only to be sent", async () => {
    const { as } = await signedIn();
    for (const noteId of ["n1", "n2", "n3"]) await noteWithSnapshot(as, noteId, 600 * KB);

    const pulled = await measure(as, pull, { since: 0 });
    expect((pulled.out as { snapshots: unknown[] }).snapshots).toHaveLength(3);
    // Before: every snapshot's bytes were read, 1.8 MB here, to send 3 headers.
    expect(pulled.read).toBeLessThan(200 * KB);

    const current = await measure(as, getBodies, {
      items: ["n1", "n2", "n3"].map((noteId) => ({ noteId, haveThroughSeq: 0 })),
    });
    expect(
      (current.out as { bodies: { snapshot: unknown }[] }).bodies.map((b) => b.snapshot),
    ).toEqual([null, null, null]);
    expect(current.read).toBeLessThan(200 * KB);

    const behind = await measure(as, getBodies, { items: [{ noteId: "n1", haveThroughSeq: -1 }] });
    const [body] = (behind.out as { bodies: { snapshot: { payload: ArrayBuffer } }[] }).bodies;
    expect(body!.snapshot.payload.byteLength).toBe(600 * KB);
  });

  test("bytes go with it: when replaced, when the note is purged, and with the account", async () => {
    vi.useFakeTimers();
    try {
      const { t, userId, as } = await signedIn();
      const kept = () =>
        t.run(async (ctx) => (await ctx.db.query("noteSnapshotPayloads").collect()).length);
      await noteWithSnapshot(as, "n1", 10 * KB);
      await as.mutation(api.notes.compact, {
        noteId: "n1",
        keyEpoch: 0,
        coversThroughSeq: 0,
        size: 0,
        payload: new ArrayBuffer(20 * KB),
      });
      expect(await kept()).toBe(1);

      await as.mutation(api.sync.push, {
        deviceId: "device-1",
        ops: [
          {
            kind: "note",
            opId: "tr",
            noteId: "n1",
            trash: { deletedAt: 3000, ts: { t: 3000, d: "device-1" } },
          },
        ],
      });
      await as.mutation(api.trash.purge, { folderIds: [], noteIds: ["n1"] });
      expect(await kept()).toBe(0);

      await noteWithSnapshot(as, "n2", 10 * KB);
      await t.mutation(internal.users.purgeAccount, { userId });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await kept()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
