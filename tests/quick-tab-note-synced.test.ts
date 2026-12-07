import "fake-indexeddb/auto";
import { beforeEach, expect, test } from "vitest";
import { db, resetLocalData } from "@/lib/db";
import { makeTabNote, waitForTabs } from "@/lib/quick/tabs";
import type { SyncStatus } from "@/lib/sync/engine";
import { createStatusStore } from "@/lib/sync/status-store";

/*
 * A quick note tab with no note is made one once this device has caught up
 * with the server: a device new to the account makes none for the tab it
 * shows at first, let go of as the account's tabs come in.
 */

const status = (over: Partial<SyncStatus> = {}): SyncStatus =>
  ({
    state: "idle",
    pending: 0,
    lastSyncAt: null,
    catchingUp: false,
    quotaFull: false,
    heldForVault: false,
    stuck: 0,
    uploadRefused: false,
    saveFailed: false,
    signInWait: false,
    uploadsWaiting: 0,
    ...over,
  }) as SyncStatus;

beforeEach(async () => {
  await resetLocalData();
});

/** As capture does: the note made once the wait is through, if still wanted. */
async function madeOnceSynced(
  noteId: string,
  store: Parameters<typeof waitForTabs>[1],
  gone: () => boolean,
) {
  if (!(await waitForTabs(noteId, store, gone))) return false;
  await makeTabNote(noteId);
  return true;
}

const notes = () =>
  db()
    .notes.filter((note) => note.noteId.startsWith("quick-tab-"))
    .count();

test("a tab let go of while this device catches up is made no note", async () => {
  const store = createStatusStore(status({ catchingUp: true, lastSyncAt: 1 }));
  let gone = false;
  const made = madeOnceSynced("quick-tab-fresh", store, () => gone);
  // The account's tabs come in, and the fresh tab goes.
  await new Promise((resolve) => setTimeout(resolve, 200));
  gone = true;
  expect(await made).toBe(false);
  expect(await notes()).toBe(0);
});

test("a tab still shown once this device has caught up is made its note", async () => {
  const store = createStatusStore(status({ catchingUp: true, lastSyncAt: 1 }));
  const made = madeOnceSynced("quick-tab-kept", store, () => false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await notes()).toBe(0);
  store.set(status({ lastSyncAt: 2 }));
  expect(await made).toBe(true);
  expect(await db().notes.get("quick-tab-kept")).toBeDefined();
});

test("on a device caught up already, a new tab's note is made at once", async () => {
  const store = createStatusStore(status({ lastSyncAt: 1 }));
  const started = Date.now();
  expect(await madeOnceSynced("quick-tab-new", store, () => false)).toBe(true);
  expect(Date.now() - started).toBeLessThan(150);
  expect(await db().notes.get("quick-tab-new")).toBeDefined();
});
