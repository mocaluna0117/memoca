import "fake-indexeddb/auto";
import type { ConvexReactClient } from "convex/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META, deviceId } from "@/lib/db/meta";
// Loaded by the sync engine only when it gets round to them, which can be
// after a test is over: loaded here, before any test, instead.
import "@/lib/media/attachments";
import "@/lib/media/report-refs";
import "@/lib/search/yomi";
import "@/lib/sync/mutations";
import "@/lib/sync/versions";
import "@/lib/quick/closed";
import "@/lib/quick/rescue";
import { appendParagraphs, quickKey } from "@/lib/quick/body";
import { digest, keepMarkWith, readClosed, reopenChanged } from "@/lib/quick/closed";
import { closeTab, openTab } from "@/lib/quick/draft";
import { makeTabNote, writeSaved } from "@/lib/quick/tabs";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc, withSentDoc } from "@/lib/sync/docs";
import { SyncEngine } from "@/lib/sync/engine";
import { createNote, setNoteTrashed } from "@/lib/sync/mutations";
import { extractText } from "@/lib/sync/ydoc";
import { fakeConvex } from "./helpers/fake-convex";
import { seedInbox } from "./helpers/seed";

const ME = "user-1";
const WAIT = { timeout: 10_000 };

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.userKey, ME);
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
});

const engines: SyncEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.restoreAllMocks();
});

/** A tab of this device's, with these lines in it, on the server. */
async function tab(lines: string[]): Promise<string> {
  const tabId = (await openTab(ME))!;
  await makeTabNote(tabId);
  await write(tabId, lines);
  return tabId;
}

/** All that is stored here back from the server, as the pull brings it (sync/apply). */
async function sent(): Promise<void> {
  const rows = await db().updates.where("pushed").equals(0).toArray();
  await db().updates.bulkPut(
    rows.map((row) => ({ ...row, data: new Uint8Array(row.data), pushed: 1 as const })),
  );
  await db().outbox.clear();
}

/**
 * Lines written in a tab, stored: as they would be, taken in from another
 * device (on the server), or written here and not sent (`unsent`).
 */
async function write(tabId: string, lines: string[], unsent = false): Promise<void> {
  const doc = await acquireDoc(tabId);
  try {
    appendParagraphs(doc, lines);
    await flushDoc(tabId);
  } finally {
    await releaseDoc(tabId);
  }
  if (!unsent) await sent();
}

/** Closed here, its mark back from the server. */
async function close(tabId: string): Promise<void> {
  await closeTab(ME, tabId);
  await sent();
}

const trashed = async (noteId: string) => (await db().notes.get(noteId))?.deletedAt !== null;
const markOf = (tabId: string) => withDetachedDoc(tabId, readClosed);

describe("a quick note tab closed", () => {
  test("is marked with what it held, the stamp it went to the trash with, and the device", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
    expect(await trashed(id)).toBe(true);
    const mark = await markOf(id);
    expect(mark).toMatchObject({
      by: await deviceId(),
      trash: (await db().notes.get(id))!.ts.trash,
    });
    // Stored, to go to the other devices.
    expect(
      await db()
        .updates.where("noteId")
        .equals(id)
        .filter((row) => row.pushed === 0)
        .count(),
    ).toBeGreaterThan(0);
  });

  test("written in after that, as it was not when it was closed: opened again", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    await write(id, ["よそで書き足した"]);
    expect(await reopenChanged([id])).toEqual([id]);
    expect(await trashed(id)).toBe(false);
    expect(await withDetachedDoc(id, extractText)).toContain("よそで書き足した");
  });

  test("its own mark coming back, nothing else written: stays closed", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    expect(await reopenChanged([id])).toEqual([]);
    expect(await trashed(id)).toBe(true);
  });

  test("closed with what the editor had not stored yet: that is in the mark, and stays closed", async () => {
    const id = await tab(["牛乳"]);
    const open = await acquireDoc(id);
    try {
      appendParagraphs(open, ["書きかけ"]);
      await closeTab(ME, id);
    } finally {
      await releaseDoc(id);
    }
    await sent();
    expect(await reopenChanged([id])).toEqual([]);
    expect(await withDetachedDoc(id, extractText)).toContain("書きかけ");
  });

  test("closed and opened again since, or closed again with no mark: the old mark says nothing", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
    await setNoteTrashed(id, false);
    await setNoteTrashed(id, true);
    await write(id, ["よそで"]);
    expect(await reopenChanged([id])).toEqual([]);
    expect(await trashed(id)).toBe(true);
  });

  test("with no mark (closed by a version before this): stays closed, as tabs always did", async () => {
    const id = await tab(["牛乳"]);
    await setNoteTrashed(id, true);
    await write(id, ["よそで"]);
    expect(await markOf(id)).toBeNull();
    expect(await reopenChanged([id])).toEqual([]);
  });

  test("not all of its body here: neither marked as it closes, nor opened again for what is missing", async () => {
    const id = await tab(["牛乳"]);
    await db().notes.update(id, { lastUpdateSeq: 99 });
    await closeTab(ME, id);
    expect(await markOf(id)).toBeNull();

    const other = await tab(["卵"]);
    await close(other);
    await write(other, ["よそで"]);
    await db().notes.update(other, { lastUpdateSeq: 99 });
    expect(await reopenChanged([other])).toEqual([]);
    // All of it come: opened again.
    await db().notes.update(other, { lastUpdateSeq: 0, snapshotSeq: 0 });
    expect(await reopenChanged([other])).toEqual([other]);
  });

  test("saved to a note locked now: stays closed (the repair pass deletes it)", async () => {
    const id = await tab(["口座"]);
    const noteId = await createNote({ folderId: null, title: "", kind: "quick" });
    const doc = await acquireDoc(id);
    writeSaved(doc, { noteId, text: "口座", folderId: null, images: [] });
    await flushDoc(id);
    await releaseDoc(id);
    await close(id);
    await db().notes.update(noteId, { locked: true });
    await write(id, ["よそで"]);
    expect(await reopenChanged([id])).toEqual([]);
  });

  test("its mark is a digest, small whatever the tab holds", async () => {
    const id = await tab(Array.from({ length: 2_000 }, (_, at) => `${at} 行目の文`));
    await closeTab(ME, id);
    const mark = (await markOf(id))!;
    expect(mark.key.length).toBeLessThan(40);
    expect(mark.refs.length).toBeLessThan(40);
    expect(mark.key).not.toBe(await withDetachedDoc(id, quickKey));
  });

  test("written in here, not sent: nothing opened, until the server has it", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    // Typed on this device, offline, as another closed it.
    await write(id, ["送っていない"], true);
    expect(await reopenChanged([id])).toEqual([]);
    expect(await trashed(id)).toBe(true);
    await sent();
    expect(await reopenChanged([id])).toEqual([id]);
  });

  test("what the device that closed it writes after (an image going in place), marked with it: opens it nowhere", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    const doc = await acquireDoc(id);
    try {
      await keepMarkWith(doc, id, () => appendParagraphs(doc, ["閉じたあとに入った"]));
      await flushDoc(id);
    } finally {
      await releaseDoc(id);
    }
    await sent();
    expect(await reopenChanged([id])).toEqual([]);
    expect(await withDetachedDoc(id, extractText)).toContain("閉じたあとに入った");

    // Not marked so (written without it): opened again.
    await write(id, ["印なし"]);
    expect(await reopenChanged([id])).toEqual([id]);
  });

  test("a mark is kept with a write only by the device that closed it, while closed so", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    const before = await markOf(id);
    // Opened again since: its mark is not changed.
    await setNoteTrashed(id, false);
    const doc = await acquireDoc(id);
    try {
      await keepMarkWith(doc, id, () => appendParagraphs(doc, ["開いてから"]));
      expect(readClosed(doc)).toEqual(before);
    } finally {
      await releaseDoc(id);
    }
  });
});

describe("as another device's writing in a closed tab comes in", () => {
  /** A sync engine that sends nothing anywhere, and takes in what it is given. */
  async function startEngine(): Promise<SyncEngine> {
    const server = fakeConvex({
      "sync:push": (args) => ({
        serverTime: Date.now(),
        activePeers: 0,
        shouldCompact: [],
        results: (args.ops as { opId: string }[]).map((op) => ({ opId: op.opId, status: "ok" })),
      }),
    });
    const engine = new SyncEngine({
      ...server.client,
      watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => {} }),
    } as unknown as ConvexReactClient);
    engines.push(engine);
    await engine.start(ME);
    return engine;
  }

  /** What another device wrote in a tab, on top of all of it: as the pull brings it. */
  async function elsewhere(tabId: string, lines: string[]) {
    const theirs = new Y.Doc();
    await withDetachedDoc(tabId, (doc) => Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc)));
    const before = Y.encodeStateVector(theirs);
    appendParagraphs(theirs, lines);
    const update = Y.encodeStateAsUpdate(theirs, before);
    theirs.destroy();
    return {
      headSeq: 50,
      cursor: 50,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [],
      updates: [
        {
          noteId: tabId,
          seq: 50,
          opId: "from-elsewhere",
          keyEpoch: 0,
          payload: toArrayBuffer(update),
          deviceId: "device-elsewhere",
        },
      ],
      snapshots: [],
      attachments: [],
    };
  }

  test("written here offline, closed elsewhere: opened again here once what was written is back from the server", async () => {
    const id = await tab(["牛乳"]);
    // Typed here, offline: not sent yet (the server takes it, but it has not come back).
    await write(id, ["オフラインで書いた"], true);
    const own = await db()
      .updates.where("noteId")
      .equals(id)
      .filter((row) => row.pushed === 0)
      .toArray();
    const engine = await startEngine();
    const receive = (batch: unknown) =>
      (engine as unknown as { receive: (batch: unknown) => Promise<void> }).receive(batch);

    // Closed on another device, as it had the tab: its trashing and its mark.
    const stamp = { t: Date.now() + 1_000, d: "device-elsewhere" };
    const theirs = new Y.Doc();
    await withSentDoc(id, (doc) => Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc)));
    const before = Y.encodeStateVector(theirs);
    theirs.getMap("quickClosed").set("closed", {
      by: "device-elsewhere",
      trash: stamp,
      key: digest(quickKey(theirs)),
      refs: digest(""),
    });
    const mark = Y.encodeStateAsUpdate(theirs, before);
    theirs.destroy();
    const row = (await db().notes.get(id))!;
    await receive({
      headSeq: 50,
      cursor: 50,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [{ ...row, deletedAt: Date.now(), ts: { ...row.ts, trash: stamp }, seq: 50 }],
      updates: [
        {
          noteId: id,
          seq: 50,
          opId: "mark-elsewhere",
          keyEpoch: 0,
          payload: toArrayBuffer(mark),
          deviceId: "device-elsewhere",
        },
      ],
      snapshots: [],
      attachments: [],
    });
    // As the server has it, nothing was written past the mark: closed.
    expect(await trashed(id)).toBe(true);

    // What was typed here comes back from the server. (Each row put again
    // whole: Dexie's update, in fake-indexeddb, writes its bytes back as a
    // plain object.)
    const table = db().updates;
    vi.spyOn(table, "update").mockImplementation((async (key: number, changes: object) => {
      const kept = await table.get(key);
      if (!kept) return 0;
      await table.put({ ...kept, data: new Uint8Array(kept.data), ...changes });
      return 1;
    }) as never);
    await receive({
      headSeq: 51,
      cursor: 51,
      complete: true,
      serverTime: Date.now(),
      folders: [],
      notes: [],
      updates: own.map((update, at) => ({
        noteId: id,
        seq: 51 + at,
        opId: update.opId,
        keyEpoch: 0,
        deviceId: "this-device",
      })),
      snapshots: [],
      attachments: [],
    });
    await vi.waitFor(async () => expect(await trashed(id)).toBe(false), WAIT);
  });

  test("taken in: the tab is opened again", async () => {
    const id = await tab(["牛乳"]);
    await close(id);
    const engine = await startEngine();
    const batch = await elsewhere(id, ["オフラインで書いた"]);
    await (engine as unknown as { receive: (batch: unknown) => Promise<void> }).receive(batch);
    await vi.waitFor(async () => expect(await trashed(id)).toBe(false), WAIT);
    expect(await withDetachedDoc(id, extractText)).toContain("オフラインで書いた");
  });
});
