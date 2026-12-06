import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, getMeta, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { createFolder, createNote, moveNote } from "@/lib/sync/mutations";
import { changeNote, lockFolder, lockUncovered, resumeUnlockJob, unlockFolder } from "@/lib/vault/cascade";
import { applyBatch } from "@/lib/sync/apply";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

beforeEach(async () => {
  await resetLocalData();
  await seedInbox();
  (await prepareVault("パスワード", FAST_ARGON)).adopt();
});

afterEach(() => vault.lock());

/** A file in the upload queue; jsdom's Blob does not survive fake-indexeddb, so a stand-in. */
const waitingUpload = (attachmentId: string, noteId: string, locked: boolean) => ({
  attachmentId,
  noteId,
  blob: { size: 10, type: "image/webp" } as unknown as Blob,
  mime: "image/webp",
  name: "a.webp",
  width: null,
  height: null,
  category: "image" as const,
  locked,
  createdAt: 0,
});

/** A server that accepts everything, recording what it was asked. */
function acceptingServer() {
  return fakeConvex({
    "vault:setFolderLock": () => ({ status: "ok" }),
    "vault:lockNote": () => ({ status: "ok" }),
    "vault:unlockNote": () => ({ status: "ok" }),
    "attachments:urls": () => ({}),
  });
}

describe("locking a folder", () => {
  test("sets the folder's flag first, then locks every plaintext note inside", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const plans = await createFolder({ parentId: work, name: "企画" });
    const a = await createNote({ folderId: work, title: "A" });
    const b = await createNote({ folderId: plans, title: "B" });
    const outside = await createNote({ folderId: null, title: "外" });

    const result = await lockFolder(server.client, null, work);
    expect(result).toMatchObject({ total: 2, done: 2, pending: [] });
    expect(server.calls[0]!.name).toBe("vault:setFolderLock");
    expect(server.callsTo("vault:lockNote").map((c) => c.args.noteId).sort()).toEqual([a, b].sort());
    expect(server.callsTo("vault:lockNote").every((c) => c.args.origin === "folder")).toBe(true);
    expect((await db().notes.get(a))).toMatchObject({ locked: true, lockOrigin: "folder", title: null });
    expect((await db().notes.get(outside))?.locked).toBe(false);
    expect((await db().folders.get(work))?.locked).toBe(true);
  });

  test("says what it could not do, instead of claiming success", async () => {
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => ({ status: "rejected", reason: "snapshotTooLargeInline" }),
      "attachments:urls": () => ({}),
    });
    const work = await createFolder({ parentId: null, name: "仕事" });
    await createNote({ folderId: work, title: "A" });
    const result = await lockFolder(server.client, null, work);
    expect(result.done).toBe(0);
    expect(result.pending).toEqual([expect.objectContaining({ reason: "snapshotTooLargeInline" })]);
  });

  test("retries a note that was only waiting for sync", async () => {
    let first = true;
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => {
        if (first) {
          first = false;
          return { status: "rejected", reason: "behind" };
        }
        return { status: "ok" };
      },
      "attachments:urls": () => ({}),
    });
    const work = await createFolder({ parentId: null, name: "仕事" });
    await createNote({ folderId: work, title: "A" });
    // Already pushed: with no sync engine here, nothing else would send it.
    await db().outbox.clear();
    const result = await lockFolder(server.client, null, work);
    expect(result).toMatchObject({ done: 1, pending: [] });
    expect(server.callsTo("vault:lockNote")).toHaveLength(2);
  });

  test("waits for a note's plain files to finish uploading before asking", async () => {
    const seen: number[] = [];
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": async () => {
        seen.push(await db().pendingUploads.count());
        return { status: "ok" };
      },
      "attachments:urls": () => ({}),
    });
    const work = await createFolder({ parentId: null, name: "仕事" });
    const noteId = await createNote({ folderId: work, title: "A" });
    await db().outbox.clear();
    await db().pendingUploads.put(waitingUpload("plain", noteId, false));
    // Uploaded a moment later.
    setTimeout(() => void db().pendingUploads.clear(), 600);

    expect(await lockFolder(server.client, null, work)).toMatchObject({ done: 1, pending: [] });
    expect(seen).toEqual([0]);
  });

  test("an encrypted file on its way does not hold the next try up", async () => {
    const seen: number[] = [];
    const server = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": async () => {
        seen.push(await db().pendingUploads.count());
        return seen.length > 1 ? { status: "ok" } : { status: "rejected", reason: "behind" };
      },
      "attachments:urls": () => ({}),
    });
    const work = await createFolder({ parentId: null, name: "仕事" });
    const noteId = await createNote({ folderId: work, title: "A" });
    await db().outbox.clear();
    // A copy a lock made, still to go up: the server does not wait for it.
    await db().pendingUploads.put(waitingUpload("copy", noteId, true));

    const started = Date.now();
    expect(await lockFolder(server.client, null, work)).toMatchObject({ done: 1, pending: [] });
    expect(seen).toEqual([1, 1]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("stops cleanly when the vault closes part way", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    await createNote({ folderId: work, title: "A" });
    await createNote({ folderId: work, title: "B" });
    server.handlers["vault:lockNote"] = () => {
      vault.lock();
      return { status: "ok" };
    };
    const result = await lockFolder(server.client, null, work);
    expect(result.aborted).toBe("vaultClosed");
    expect(result.done).toBe(1);
    expect(result.pending).toHaveLength(1);
  });
});

describe("taking a folder's lock off", () => {
  test("waits for every file of a note on its way, encrypted ones too", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const noteId = await createNote({ folderId: work, title: "A" });
    await db().outbox.clear();
    await lockFolder(server.client, null, work);
    await db().outbox.clear();
    await db().pendingUploads.put(waitingUpload("copy", noteId, true));
    setTimeout(() => void db().pendingUploads.clear(), 600);

    expect(await unlockFolder(server.client, null, work)).toMatchObject({ done: 1, pending: [] });
    expect(server.callsTo("vault:unlockNote")).toHaveLength(1);
    expect(await db().pendingUploads.count()).toBe(0);
  });

  test("keeps notes locked by hand, and unlocks only what the folder locked", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const byHand = await createNote({ folderId: work, title: "自分で" });
    const byFolder = await createNote({ folderId: work, title: "フォルダで" });
    await lockFolder(server.client, null, work);
    await db().notes.update(byHand, { lockOrigin: "note" });

    const result = await unlockFolder(server.client, null, work);
    expect(result).toMatchObject({ total: 1, done: 1, kept: 1, pending: [] });
    expect(server.callsTo("vault:unlockNote").map((c) => c.args.noteId)).toEqual([byFolder]);
    expect((await db().notes.get(byHand))?.locked).toBe(true);
    expect((await db().notes.get(byFolder))?.locked).toBe(false);
    // Finished, so nothing is left to resume.
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });

  test("remembers what it could not finish, and resumes it later", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const note = await createNote({ folderId: work, title: "A" });
    await lockFolder(server.client, null, work);

    server.handlers["vault:unlockNote"] = () => ({ status: "rejected", reason: "serverBusy" });
    const partial = await unlockFolder(server.client, null, work);
    expect(partial.pending).toHaveLength(1);
    const lockTs = (await db().folders.get(work))!.ts.lock;
    expect(await getMeta(META.unlockJob, [])).toEqual([{ folderId: work, noteIds: [note], lockTs }]);

    server.handlers["vault:unlockNote"] = () => ({ status: "ok" });
    const resumed = await resumeUnlockJob(server.client, null);
    expect(resumed).toMatchObject({ done: 1, pending: [] });
    expect((await db().notes.get(note))?.locked).toBe(false);
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });

  test("locked again after it, the rest is not unlocked, whatever the folder's lock is said to be after", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const note = await createNote({ folderId: work, title: "契約書" });
    await lockFolder(server.client, null, work);
    server.handlers["vault:unlockNote"] = () => ({ status: "rejected", reason: "serverBusy" });
    await unlockFolder(server.client, null, work);
    await lockFolder(server.client, null, work);
    expect(await getMeta(META.unlockJob, null)).toBeNull();

    // Even a job left over, the folder said to be unlocked again under another stamp.
    await setMeta(META.unlockJob, [{ folderId: work, noteIds: [note], lockTs: { t: 1, d: "here" } }]);
    const folder = (await db().folders.get(work))!;
    await db().folders.put({ ...folder, locked: false, ts: { ...folder.ts, lock: { t: Date.now() + 1, d: "elsewhere" } } });
    server.handlers["vault:unlockNote"] = () => ({ status: "ok" });
    const before = server.callsTo("vault:unlockNote").length;
    await resumeUnlockJob(server.client, null);
    // Before: the repair pass took the lock off the note the person had locked again.
    expect(server.callsTo("vault:unlockNote")).toHaveLength(before);
    expect((await db().notes.get(note))?.locked).toBe(true);
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });

  test("a note of it locked again by hand is not unlocked by the rest", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const a = await createNote({ folderId: work, title: "A" });
    const b = await createNote({ folderId: work, title: "B" });
    await lockFolder(server.client, null, work);
    server.handlers["vault:unlockNote"] = () => ({ status: "rejected", reason: "serverBusy" });
    await unlockFolder(server.client, null, work);
    server.handlers["vault:unlockNote"] = () => ({ status: "ok" });
    expect(await changeNote(server.client, null, a, "lock", "note")).toBeNull();
    const jobs = await getMeta<{ noteIds: string[] }[]>(META.unlockJob, []);
    expect(jobs.map((job) => job.noteIds)).toEqual([[b]]);
  });
});

describe("two folders' unlocks left part way", () => {
  test("both are remembered and both resumed: the second does not take the first's place", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const home = await createFolder({ parentId: null, name: "家" });
    const a = await createNote({ folderId: work, title: "A" });
    const b = await createNote({ folderId: home, title: "B" });
    await lockFolder(server.client, null, work);
    await lockFolder(server.client, null, home);

    server.handlers["vault:unlockNote"] = () => ({ status: "rejected", reason: "serverBusy" });
    await unlockFolder(server.client, null, work);
    await unlockFolder(server.client, null, home);
    expect(await getMeta(META.unlockJob, [])).toEqual([
      { folderId: work, noteIds: [a], lockTs: (await db().folders.get(work))!.ts.lock },
      { folderId: home, noteIds: [b], lockTs: (await db().folders.get(home))!.ts.lock },
    ]);

    server.handlers["vault:unlockNote"] = () => ({ status: "ok" });
    const resumed = await resumeUnlockJob(server.client, null);
    expect(resumed).toMatchObject({ total: 2, done: 2, pending: [] });
    expect((await db().notes.get(a))?.locked).toBe(false);
    expect((await db().notes.get(b))?.locked).toBe(false);
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });

  test("one kept by an older version, without the stamp it was unlocked with, is let go: its notes stay locked", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const a = await createNote({ folderId: work, title: "A" });
    await lockFolder(server.client, null, work);
    server.handlers["vault:unlockNote"] = () => ({ status: "rejected", reason: "serverBusy" });
    await unlockFolder(server.client, null, work);
    await setMeta(META.unlockJob, { folderId: work, noteIds: [a] });
    server.handlers["vault:unlockNote"] = () => ({ status: "ok" });
    const before = server.callsTo("vault:unlockNote").length;
    expect(await resumeUnlockJob(server.client, null)).toBeNull();
    expect(server.callsTo("vault:unlockNote")).toHaveLength(before);
    expect((await db().notes.get(a))?.locked).toBe(true);
    expect(await getMeta(META.unlockJob, null)).toBeNull();
  });
});

describe("the repair pass", () => {
  test("leaves a plaintext note it did not set out to lock for the person, by name", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    await lockFolder(server.client, null, work);
    // Written on a device that did not know about the lock yet, or made by the server.
    const late = await createNote({ folderId: work, title: "あとから" });
    const written = (await db().notes.get(late))!;
    await db().notes.put({ ...written, locked: false, keyEpoch: 0, wrappedKey: undefined, title: "あとから" });
    // Made elsewhere: nothing of it written here (not the record a note made here in a locked folder has).
    await db().updates.where("noteId").equals(late).delete();
    await db().outbox.clear();
    const asked = server.callsTo("vault:lockNote").length;

    // Before: locked here, the server's text sealed as the person's.
    expect(await lockUncovered(server.client, null)).toEqual({ finished: 0, left: ["あとから"] });
    expect(server.callsTo("vault:lockNote")).toHaveLength(asked);
    expect((await db().notes.get(late))?.locked).toBe(false);

    // The person looks, and locks it.
    expect(await changeNote(server.client, null, late, "lock", "folder")).toBeNull();
    expect((await db().notes.get(late))?.locked).toBe(true);
  });

  test("a note locked before and found unlocked is not locked with a new key", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    const account = await createNote({ folderId: work, title: "口座" });
    await lockFolder(server.client, null, work);
    const locked = (await db().notes.get(account))!;
    expect(locked).toMatchObject({ locked: true, keyEpoch: 1 });
    // Said to have been unlocked on another device, with what the server sends.
    await db().notes.put({ ...locked, locked: false, keyEpoch: 2, wrappedKey: undefined, title: "口座" });
    const asked = server.callsTo("vault:lockNote").length;

    // Before: locked again here at epoch 3, sealing the server's text as the person's.
    expect(await lockUncovered(server.client, null)).toEqual({ finished: 0, left: ["口座"] });
    expect(server.callsTo("vault:lockNote")).toHaveLength(asked);
    expect(await db().notes.get(account)).toMatchObject({ locked: false, keyEpoch: 2 });
  });

  test("a folder's lock refused note by note is finished, a note locked before included", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const once = await createNote({ folderId: work, title: "一度ロックした" });
    const fresh = await createNote({ folderId: work, title: "新しい" });
    const accepting = acceptingServer();
    expect(await changeNote(accepting.client, null, once, "lock", "note")).toBeNull();
    expect(await changeNote(accepting.client, null, once, "unlock", "note")).toBeNull();
    expect(await db().notes.get(once)).toMatchObject({ locked: false, keyEpoch: 2 });

    // The folder's flag goes on; its notes are refused this time.
    const refusing = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => ({ status: "rejected", reason: "quotaExceeded" }),
      "attachments:urls": () => ({}),
    });
    const cut = await lockFolder(refusing.client, null, work);
    expect(cut.pending.map((p) => p.noteId).sort()).toEqual([once, fresh].sort());

    expect(await lockUncovered(accepting.client, null)).toEqual({ finished: 2, left: [] });
    expect((await db().notes.get(once))?.locked).toBe(true);
    expect((await db().notes.get(fresh))?.locked).toBe(true);
    // Done with: nothing is kept of what was set out to do.
    expect(await getMeta(META.lockIntents, null)).toBeNull();
  });

  test("a folder's lock that stops part way (offline) is finished, notes not reached included", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const accepting = acceptingServer();
    const ids: string[] = [];
    for (const title of ["一", "二", "三"]) {
      const id = await createNote({ folderId: work, title });
      // Each locked and unlocked once: a folder unlocked before, locked again.
      expect(await changeNote(accepting.client, null, id, "lock", "note")).toBeNull();
      expect(await changeNote(accepting.client, null, id, "unlock", "note")).toBeNull();
      ids.push(id);
    }
    const online = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let locks = 0;
    const dropping = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => {
        // The network goes once the first note is locked.
        if (++locks === 1) Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
        return { status: "ok" };
      },
      "attachments:urls": () => ({}),
    });
    try {
      const cut = await lockFolder(dropping.client, null, work);
      expect(cut).toMatchObject({ done: 1, aborted: "offline" });
    } finally {
      if (online) Object.defineProperty(navigator, "onLine", online);
      else delete (navigator as { onLine?: boolean }).onLine;
    }

    // Before: the two not reached had no note of the lock, were taken for
    // notes unlocked elsewhere, and stayed plaintext under the lock.
    expect(await lockUncovered(accepting.client, null)).toEqual({ finished: 2, left: [] });
    for (const id of ids) expect((await db().notes.get(id))?.locked).toBe(true);
  });

  test("a note purged and made again under its id is not the one this device meant to lock", async () => {
    const work = await createFolder({ parentId: null, name: "仕事" });
    const meant = await createNote({ folderId: work, title: "予定" });
    const refusing = fakeConvex({
      "vault:setFolderLock": () => ({ status: "ok" }),
      "vault:lockNote": () => ({ status: "rejected", reason: "quotaExceeded" }),
      "attachments:urls": () => ({}),
    });
    await lockFolder(refusing.client, null, work);
    const row = (await db().notes.get(meant))!;
    const remote = { ...row, purged: true, seq: 50 };
    await applyBatch({
      headSeq: 50, cursor: 50, complete: true, serverTime: Date.now(),
      folders: [], notes: [remote], updates: [], snapshots: [], attachments: [],
    } as never);
    // Made again by the server, plaintext, under the same id and epoch.
    await applyBatch({
      headSeq: 51, cursor: 51, complete: true, serverTime: Date.now(),
      folders: [], notes: [{ ...row, purged: false, title: "予定", seq: 51 }], updates: [], snapshots: [], attachments: [],
    } as never);
    const server = acceptingServer();

    expect(await lockUncovered(server.client, null)).toEqual({ finished: 0, left: ["予定"] });
    expect(server.callsTo("vault:lockNote")).toHaveLength(0);
  });

  test("a plaintext note moved under a lock from here is locked by it", async () => {
    const server = acceptingServer();
    const work = await createFolder({ parentId: null, name: "仕事" });
    await lockFolder(server.client, null, work);
    const loose = await createNote({ folderId: null, title: "外" });
    // Moved without locking first (a quick note saved again into another folder).
    await moveNote(loose, work);

    expect(await lockUncovered(server.client, null)).toEqual({ finished: 1, left: [] });
    expect((await db().notes.get(loose))?.locked).toBe(true);
  });
});
