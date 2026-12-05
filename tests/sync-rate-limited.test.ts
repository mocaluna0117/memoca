import "fake-indexeddb/auto";
import type { ConvexReactClient } from "convex/react";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import "@/lib/media/attachments";
import "@/lib/media/report-refs";
import "@/lib/sync/mutations";
import { SyncEngine } from "@/lib/sync/engine";
import { rateLimitedFor } from "@/lib/sync/rate-limited";
import { fakeConvex } from "./helpers/fake-convex";

/** The engine works in the background, which a busy machine slows. */
const WAIT = { timeout: 10_000 };
/** How long the server says to wait (convex/lib/rateLimits), as short as the engine takes. */
const RETRY_AFTER = 1_000;
let engine: SyncEngine | null = null;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
});

afterEach(() => {
  engine?.stop();
  engine = null;
  vi.restoreAllMocks();
});

/** A server that takes every op, and refuses every push for the limit until `limitedUntil`. */
function server() {
  const state = { limitedUntil: Date.now() + RETRY_AFTER };
  const fake = fakeConvex({
    "sync:push": (args) => {
      const left = state.limitedUntil - Date.now();
      if (left > 0) {
        throw new ConvexError({ code: "RATE_LIMITED", message: "多すぎます。", retryAfter: left });
      }
      const ops = args.ops as { opId: string }[];
      return {
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: ops.map((op) => ({ opId: op.opId, status: "ok" })),
      };
    },
  });
  const client = {
    ...fake.client,
    watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => {} }),
  };
  return { fake, state, client: client as unknown as ConvexReactClient };
}

const queue = (opId: string, createdAt: number) =>
  db().outbox.put({
    opId,
    kind: "note",
    entityId: `n-${opId}`,
    payload: { kind: "note", opId, noteId: `n-${opId}` },
    createdAt,
    attempts: 0,
  });

test("edits refused for the account's limit are not counted against, nor set aside: they wait, and go after the wait by themselves", async () => {
  await queue("a", 0);
  await queue("b", 1);
  const { fake, client } = server();
  engine = new SyncEngine(client);
  await engine.start("me");
  await vi.waitFor(() => expect(fake.callsTo("sync:push").length).toBeGreaterThan(0), WAIT);
  // Kicked again and again, as edits come: still waiting, none sent alone, none set aside.
  for (let i = 0; i < 4; i += 1) {
    engine.kick(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const rows = await db().outbox.toArray();
  expect(rows.map((row) => [row.opId, row.attempts, row.stuck])).toEqual([
    ["a", 0, undefined],
    ["b", 0, undefined],
  ]);
  expect(fake.callsTo("sync:push").length).toBe(1);
  expect(engine.current.state).not.toBe("error");
  // Not kicked again: sent once the wait has passed.
  await vi.waitFor(async () => expect(await db().outbox.count()).toBe(0), WAIT);
  expect(fake.callsTo("sync:push").length).toBe(2);
}, 20_000);

test("the wait is read from the server's refusal, and kept within bounds", () => {
  const limited = (data: Record<string, string | number>) => rateLimitedFor(new ConvexError(data));
  expect(limited({ code: "RATE_LIMITED", retryAfter: 5_000 })).toBe(5_000);
  expect(limited({ code: "RATE_LIMITED", retryAfter: 3 })).toBe(1_000);
  expect(limited({ code: "RATE_LIMITED", retryAfter: 10 * 60 * 60_000 })).toBe(60 * 60_000);
  expect(limited({ code: "RATE_LIMITED" })).toBe(60_000);
  expect(limited({ code: "UNAUTHENTICATED" })).toBeNull();
  expect(rateLimitedFor(new Error("network"))).toBeNull();
});

test("edits an earlier version set aside for the limit are sent again as the engine starts", async () => {
  await db().outbox.put({
    opId: "old",
    kind: "note",
    entityId: "n-old",
    payload: { kind: "note", opId: "old", noteId: "n-old" },
    createdAt: 0,
    attempts: 3,
    stuck: 1,
    lastError:
      '[CONVEX M(sync:push)] Uncaught ConvexError: {"code":"RATE_LIMITED","message":"多すぎます。","retryAfter":1000}',
  });
  const { state, client } = server();
  state.limitedUntil = 0;
  engine = new SyncEngine(client);
  await engine.start("me");
  await vi.waitFor(async () => expect(await db().outbox.get("old")).toBeUndefined(), WAIT);
}, 20_000);
