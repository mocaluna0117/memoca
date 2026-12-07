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
import { appendParagraphs } from "@/lib/quick/body";
import { readClosed, reopenChanged } from "@/lib/quick/closed";
import { closeTab, openTab } from "@/lib/quick/draft";
import { makeTabNote, writeSaved } from "@/lib/quick/tabs";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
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

/** A tab of this device's, with these lines in it, stored. */
async function tab(lines: string[]): Promise<string> {
  const tabId = (await openTab(ME))!;
  await makeTabNote(tabId);
  await write(tabId, lines);
  return tabId;
}

/** Lines written in a tab, here (as they would be, taken in from another device), stored. */
async function write(tabId: string, lines: string[]): Promise<void> {
  const doc = await acquireDoc(tabId);
  try {
    appendParagraphs(doc, lines);
    await flushDoc(tabId);
  } finally {
    await releaseDoc(tabId);
  }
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
    await closeTab(ME, id);
    await write(id, ["よそで書き足した"]);
    expect(await reopenChanged([id])).toEqual([id]);
    expect(await trashed(id)).toBe(false);
    expect(await withDetachedDoc(id, extractText)).toContain("よそで書き足した");
  });

  test("its own mark coming back, nothing else written: stays closed", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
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
    await closeTab(ME, other);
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
    await closeTab(ME, id);
    await db().notes.update(noteId, { locked: true });
    await write(id, ["よそで"]);
    expect(await reopenChanged([id])).toEqual([]);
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

  test("taken in: the tab is opened again", async () => {
    const id = await tab(["牛乳"]);
    await closeTab(ME, id);
    const engine = await startEngine();
    const batch = await elsewhere(id, ["オフラインで書いた"]);
    await (engine as unknown as { receive: (batch: unknown) => Promise<void> }).receive(batch);
    await vi.waitFor(async () => expect(await trashed(id)).toBe(false), WAIT);
    expect(await withDetachedDoc(id, extractText)).toContain("オフラインで書いた");
  });
});
