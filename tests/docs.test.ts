import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { db, resetLocalData } from "@/lib/db";
import { appendParagraphs, prependParagraphs } from "@/lib/quick/body";
import {
  STAMP_EVERY_MS,
  acquireDoc,
  flushAll,
  flushDoc,
  hasUnsavedEdits,
  openDoc,
  releaseDoc,
  reloadDoc, PREVIEW_EVERY_MS, WARM_MS, warmDoc } from "@/lib/sync/docs";
import { ctx } from "@/lib/crypto/context";
import { seal } from "@/lib/crypto/primitives";
import { type VaultRecord, prepareVault, unlockWithPassword, vault } from "@/lib/crypto/vault";
import { onAlert } from "@/lib/sync/alerts";
import { bodyFragment, extractText } from "@/lib/sync/ydoc";
import type { Note } from "@/lib/types";
import { valid } from "./helpers/blocknote";
import { FAST_ARGON, zero } from "./helpers/seed";

const note = (noteId: string): Note => ({
  noteId,
  folderId: null,
  kind: "note",
  title: noteId,
  preview: null,
  pinned: false,
  sortKey: "a",
  locked: false,
  keyEpoch: 0,
  deletedAt: null,
  purged: false,
  lastUpdateSeq: 0,
  snapshotSeq: 0,
  ts: { title: zero, preview: zero, place: zero, pin: zero, trash: zero, lock: zero },
  seq: 0,
  updatedAt: 0,
});

const saved = () => db().updates.where("noteId").equals("n1").count();

/**
 * Makes the next update fail to be stored, as a lost connection to storage
 * or a full disk does.
 */
function failNextWrite() {
  const updates = db().updates;
  const add = updates.add.bind(updates);
  let failed = false;
  vi.spyOn(updates, "add").mockImplementation(((row: never) => {
    if (failed) return add(row);
    failed = true;
    return Promise.reject(new Error("UnknownError: Connection to Indexed Database server lost"));
  }) as never);
}

/** The note as storage has it, open or not: what a reload would read. */
async function stored(): Promise<Y.Doc> {
  const doc = new Y.Doc();
  for (const row of await db().updates.where("noteId").equals("n1").toArray()) {
    Y.applyUpdate(doc, row.data);
  }
  return doc;
}

/** The note as another device gets it: every update sent to the server. */
async function elsewhere(): Promise<Y.Doc> {
  const doc = new Y.Doc();
  for (const op of await db().outbox.where("kind").equals("update").toArray()) {
    Y.applyUpdate(doc, new Uint8Array((op.payload as { payload: ArrayBuffer }).payload));
  }
  return doc;
}

beforeEach(async () => {
  await resetLocalData();
  await db().notes.put(note("n1"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  // A test that stopped half way leaves the note open: closed, so that the
  // next one opens it afresh.
  while (openDoc("n1")) await releaseDoc("n1");
});

describe("one live document per note", () => {
  test("two callers opening it at the same moment get the same document", async () => {
    const [first, second] = await Promise.all([acquireDoc("n1"), acquireDoc("n1")]);
    expect(second).toBe(first);
    expect(openDoc("n1")).toBe(first);

    // Both hold it: closed only when both let go.
    await releaseDoc("n1");
    expect(openDoc("n1")).toBe(first);
    await releaseDoc("n1");
    expect(openDoc("n1")).toBeUndefined();
  });

  test("opened again while its last edits are being written, it stays usable and saves", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "閉じる前");
    // Let go, and open it again before that finishes writing.
    const closing = releaseDoc("n1");
    const again = await acquireDoc("n1");
    await closing;

    expect(again).toBe(doc);
    expect(again.isDestroyed).toBe(false);
    expect(openDoc("n1")).toBe(doc);
    const before = await saved();
    again.getText("t").insert(0, "開き直した後");
    await flushAll();
    expect(await saved()).toBe(before + 1);
    await releaseDoc("n1");
    expect(openDoc("n1")).toBeUndefined();
  });
});

describe("a document built ahead of its editor (a row pressed, a note chosen)", () => {
  /** Lets storage's reads and writes finish (setImmediate stays real). */
  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  test("is the one the editor then gets, read from storage once, whether it is ready or still being read", async () => {
    const reads = vi.spyOn(db().notes, "get");
    warmDoc("n1");
    warmDoc("n1");
    const doc = await acquireDoc("n1");
    expect(openDoc("n1")).toBe(doc);
    expect(reads).toHaveBeenCalledTimes(1);
    // Built, then asked for.
    await releaseDoc("n1");
    warmDoc("n1");
    await settle();
    const again = await acquireDoc("n1");
    expect(openDoc("n1")).toBe(again);
    await releaseDoc("n1");
    expect(openDoc("n1")).toBeUndefined();
  });

  test("nobody taking it up (a row pressed to drag it), it is let go of after a while; taken up, it is not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    warmDoc("n1");
    await settle();
    expect(openDoc("n1")).toBeDefined();
    await vi.advanceTimersByTimeAsync(WARM_MS);
    await settle();
    expect(openDoc("n1")).toBeUndefined();

    warmDoc("n1");
    await settle();
    const doc = await acquireDoc("n1");
    await vi.advanceTimersByTimeAsync(WARM_MS);
    await settle();
    expect(openDoc("n1")).toBe(doc);
    expect(doc.isDestroyed).toBe(false);
  });

  test("an edit made in it before it is let go of is saved, not lost with it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    warmDoc("n1");
    await settle();
    openDoc("n1")!.getText("t").insert(0, "先に開いた文書への編集");
    await vi.advanceTimersByTimeAsync(WARM_MS);
    await settle();
    expect(openDoc("n1")).toBeUndefined();
    expect((await stored()).getText("t").toString()).toBe("先に開いた文書への編集");
  });
});

describe("a locked note's document built while the vault was closed", () => {
  const PASSWORD = "パスワード";
  const SECRET = "金庫の中のメモ";
  let record: VaultRecord;
  const text = (doc: Y.Doc) => doc.getText("t").toString();

  /** A note locked under epoch 1, its one edit sealed, and the vault closed. */
  beforeEach(async () => {
    const prepared = await prepareVault(PASSWORD, FAST_ARGON);
    record = { ...prepared.record, passkeys: [], version: 1 };
    prepared.adopt();
    const { key, wrapped } = await vault.createNoteKey("n2", 1);
    const doc = new Y.Doc();
    doc.getText("t").insert(0, SECRET);
    const sealed = await seal(key, Y.encodeStateAsUpdate(doc), ctx.yjsUpdate("n2", 1));
    doc.destroy();
    await db().notes.put({ ...note("n2"), locked: true, keyEpoch: 1, wrappedKey: wrapped });
    await db().updates.add({
      noteId: "n2",
      seq: 1,
      opId: "u1",
      keyEpoch: 1,
      data: sealed.ct,
      iv: sealed.iv,
      pushed: 1,
      createdAt: 0,
    });
    vault.lock();
  });

  afterEach(async () => {
    while (openDoc("n2")) await releaseDoc("n2");
    vault.lock();
  });

  test("built ahead (its row pressed), then the vault opened from its pane: the editor gets it read with the key", async () => {
    warmDoc("n2");
    await vi.waitFor(() => expect(openDoc("n2")).toBeDefined());
    expect(text(openDoc("n2")!)).toBe("");
    await unlockWithPassword(record, PASSWORD);
    const doc = await acquireDoc("n2");
    expect(text(doc)).toBe(SECRET);
    expect(openDoc("n2")).toBe(doc);
  });

  test("held open while the vault was closed, it is read again in place as the vault opens", async () => {
    const doc = await acquireDoc("n2");
    expect(text(doc)).toBe("");
    await unlockWithPassword(record, PASSWORD);
    await vi.waitFor(() => expect(text(doc)).toBe(SECRET));
    expect(openDoc("n2")).toBe(doc);
  });

  test("built with the vault open, it is the one built ahead, not built again", async () => {
    await unlockWithPassword(record, PASSWORD);
    warmDoc("n2");
    await vi.waitFor(() => expect(openDoc("n2")).toBeDefined());
    const ahead = openDoc("n2");
    const doc = await acquireDoc("n2");
    expect(doc).toBe(ahead);
    expect(text(doc)).toBe(SECRET);
  });
});

describe("saving an open note's edits", () => {
  test("writes the waiting ones at once when asked, and nothing when none wait", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "すぐ保存");
    await flushDoc("n1");
    expect(await saved()).toBe(1);
    await flushDoc("n1");
    expect(await saved()).toBe(1);
    await releaseDoc("n1");
    // And a note nobody has open has nothing to write.
    await flushDoc("n1");
    expect(await saved()).toBe(1);
  });
});

describe("reloading an open note from storage", () => {
  test("keeps an edit made while the stored version is being read", async () => {
    const doc = await acquireDoc("n1");
    const reloading = reloadDoc("n1");
    doc.getText("t").insert(0, "読み込み中の編集");
    await reloading;
    await flushAll();

    expect(await saved()).toBe(1);
    await releaseDoc("n1");
    // Built again from storage alone, it still has the edit.
    const again = await acquireDoc("n1");
    expect(again).not.toBe(doc);
    expect(again.getText("t").toString()).toBe("読み込み中の編集");
    await releaseDoc("n1");
  });

  test("still saves an edit that was waiting to be saved, without being asked to", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "待っていた編集");
    await reloadDoc("n1");
    // Nothing flushes it by hand: the usual short wait does.
    await vi.waitFor(async () => expect(await saved()).toBe(1), { timeout: 3_000, interval: 50 });
    await releaseDoc("n1");
  });
});

describe("how far the stored body reaches", () => {
  test("is not written back by a save, which a pull may have moved on meanwhile", async () => {
    // Caught up to the server's fifth update, as the pull records it.
    await db().bodies.put({ noteId: "n1", throughSeq: 5, keyEpoch: 0, text: "", updatedAt: 0 });
    const doc = await acquireDoc("n1");
    appendParagraphs(doc, ["本文"]);
    const put = vi.spyOn(db().bodies, "put");
    await flushDoc("n1");
    // Changed in place, the reach left to the pull: read before and written
    // back whole, a save could put it back to where it was before the pull.
    expect(put.mock.calls.some(([row]) => "throughSeq" in row)).toBe(false);
    const body = (await db().bodies.get("n1"))!;
    expect(body.throughSeq).toBe(5);
    expect(body.text).toBe("本文");
    await releaseDoc("n1");
  });
});

describe("an edit larger than the server takes in one piece", () => {
  test("is stored and queued in pieces, each under the limit, that together hold it all", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "a".repeat(600_000));
    doc.getText("t").insert(600_000, "b".repeat(600_000));
    await flushDoc("n1");
    const ops = await db().outbox.where("kind").equals("update").toArray();
    expect(ops.length).toBe(2);
    for (const op of ops) {
      expect((op.payload as { payload: ArrayBuffer }).payload.byteLength).toBeLessThan(900_000);
    }
    expect((await elsewhere()).getText("t").toString().length).toBe(1_200_000);
    expect((await stored()).getText("t").toString().length).toBe(1_200_000);
    await releaseDoc("n1");
  });
});

describe("an edit that could not be stored", () => {
  test("is said, until one is stored again", async () => {
    const heard: string[] = [];
    const stop = onAlert((alert) => heard.push(alert));
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    failNextWrite();
    await flushDoc("n1").catch(() => undefined);
    expect(heard).toEqual(["saveFailed"]);
    doc.getText("t").insert(1, "二");
    await flushDoc("n1");
    expect(heard).toEqual(["saveFailed", "saveOk"]);
    stop();
    await releaseDoc("n1");
  });

  test("is kept, and stored with the next one, which builds on it", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    failNextWrite();
    await expect(flushDoc("n1")).rejects.toThrow("Connection");
    expect(hasUnsavedEdits()).toBe(true);

    doc.getText("t").insert(1, "二");
    await flushDoc("n1");
    expect(hasUnsavedEdits()).toBe(false);
    expect((await stored()).getText("t").toString()).toBe("一二");
    expect((await elsewhere()).getText("t").toString()).toBe("一二");
    await releaseDoc("n1");
  });

  test("the quick note, saved again into the note a failed save made, is stored whole", async () => {
    // What the quick note's save does with the body, each time it is pressed.
    const save = async (lines: string[]) => {
      const doc = await acquireDoc("n1");
      try {
        const fragment = bodyFragment(doc);
        if (fragment.length > 0) doc.transact(() => fragment.delete(0, fragment.length));
        appendParagraphs(doc, lines);
      } finally {
        await releaseDoc("n1");
      }
    };
    failNextWrite();
    await expect(save(["本文"])).rejects.toThrow("Connection");
    // Still open, holding what it could not store, for the next save to find.
    const kept = openDoc("n1");
    expect(kept && extractText(kept)).toBe("本文");

    await save(["本文", "続き"]);
    expect(openDoc("n1")).toBeUndefined();
    // Read afresh, as a reload does, and as another device gets it from the server.
    for (const doc of [await stored(), await elsewhere()]) {
      expect(extractText(doc)).toBe("本文\n続き");
      expect(valid(doc)).toBe(true);
      expect(doc.store.pendingStructs).toBeNull();
    }
  });

  test("while the note closes, is stored by the close, not lost with the document", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "閉じる前");
    failNextWrite();
    // The usual short wait is up and the write starts; the note closes meanwhile.
    const writing = flushDoc("n1");
    const closing = releaseDoc("n1");
    await expect(writing).rejects.toThrow("Connection");
    await closing;

    expect(openDoc("n1")).toBeUndefined();
    expect((await stored()).getText("t").toString()).toBe("閉じる前");
  });

  test("is not overtaken: an edit made while it was being written is stored with it, not before it", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    failNextWrite();
    const first = flushDoc("n1");
    doc.getText("t").insert(1, "二");
    const second = flushDoc("n1");
    await expect(first).rejects.toThrow("Connection");
    await second;

    // Nothing is written after this: were the page to go now, storage alone has both.
    expect((await stored()).getText("t").toString()).toBe("一二");
    await releaseDoc("n1");
  });

  test("is stored and queued for the server together, or not at all", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    vi.spyOn(db().outbox, "put").mockRejectedValueOnce(new Error("QuotaExceededError"));
    await expect(flushDoc("n1")).rejects.toThrow("QuotaExceededError");
    // Not stored without its place in the queue, which would keep it off the server for good.
    expect(await saved()).toBe(0);

    await flushDoc("n1");
    expect(await saved()).toBe(1);
    expect((await elsewhere()).getText("t").toString()).toBe("一");
    await releaseDoc("n1");
  });
});

describe("the note's updatedAt while it is typed in", () => {
  const FLUSH_MS = 500;
  const updatedAt = async () => (await db().notes.get("n1"))!.updatedAt;
  /** Lets the writes a flush or a stamp started reach storage (setImmediate stays real). */
  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  /** The usual short wait, and what it writes. */
  const flushed = async () => {
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    await settle();
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // Its first line is its preview already: a flush writes the stamp alone.
    await db().notes.update("n1", { preview: "" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("is written by the first flush, and not by one half a second on", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    const first = await updatedAt();
    expect(first).toBe(Date.now());

    doc.getText("t").insert(1, "二");
    await flushed();
    expect(await updatedAt()).toBe(first);
  });

  test("the edits after it are stamped once ten seconds are up", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    const first = await updatedAt();
    doc.getText("t").insert(1, "二");
    await flushed();

    await vi.advanceTimersByTimeAsync(STAMP_EVERY_MS - FLUSH_MS - 1);
    await settle();
    expect(await updatedAt()).toBe(first);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(await updatedAt()).toBe(first + STAMP_EVERY_MS);
  });

  test("closed with such a write still to come, it is written at once", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    const first = await updatedAt();
    doc.getText("t").insert(1, "二");
    await flushed();
    await vi.advanceTimersByTimeAsync(1_000);

    await releaseDoc("n1");
    expect(openDoc("n1")).toBeUndefined();
    expect(await updatedAt()).toBe(Date.now());
    expect(await updatedAt()).toBe(first + 1_500);
  });

  test("opened again as that write is made, it stays usable", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    doc.getText("t").insert(1, "二");
    await flushed();
    // Opened again in the middle of the close's own updatedAt write.
    const notes = db().notes;
    const update = notes.update.bind(notes);
    let again: Y.Doc | null = null;
    vi.spyOn(notes, "update").mockImplementationOnce((async (
      key: string,
      changes: Partial<Note>,
    ) => {
      again = await acquireDoc("n1");
      return update(key, changes);
    }) as unknown as typeof notes.update);
    await releaseDoc("n1");

    expect(again).toBe(doc);
    expect(doc.isDestroyed).toBe(false);
    expect(openDoc("n1")).toBe(doc);
    const before = await saved();
    doc.getText("t").insert(2, "三");
    await flushAll();
    expect(await saved()).toBe(before + 1);
    await releaseDoc("n1");
    expect(openDoc("n1")).toBeUndefined();
  });

  test("a changed first line is written at once, whenever the last was", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    const first = await updatedAt();

    appendParagraphs(doc, ["本文"]);
    await flushed();
    expect((await db().notes.get("n1"))?.preview).toBe("本文");
    expect(await updatedAt()).toBe(first + FLUSH_MS);
  });

  test("a first line changed again within PREVIEW_EVERY_MS waits, and is written as it is then", async () => {
    const preview = async () => (await db().notes.get("n1"))?.preview;
    const doc = await acquireDoc("n1");
    appendParagraphs(doc, ["一行目"]);
    await flushed();
    expect(await preview()).toBe("一行目");

    // Typed on in the first line: not written with every flush.
    prependParagraphs(doc, ["二"]);
    await flushed();
    prependParagraphs(doc, ["三"]);
    await flushed();
    expect(await preview()).toBe("一行目");
    await vi.advanceTimersByTimeAsync(PREVIEW_EVERY_MS);
    await settle();
    expect(await preview()).toBe("三");
  });

  test("closed, or flushed as the page goes, a first line still to be written is written at once", async () => {
    const preview = async () => (await db().notes.get("n1"))?.preview;
    const doc = await acquireDoc("n1");
    appendParagraphs(doc, ["一行目"]);
    await flushed();
    prependParagraphs(doc, ["二"]);
    await flushed();
    expect(await preview()).toBe("一行目");
    await flushAll();
    expect(await preview()).toBe("二");

    prependParagraphs(doc, ["三"]);
    await flushed();
    await releaseDoc("n1");
    expect(await preview()).toBe("三");
  });

  test("opened again, it is written by the first flush, however recent the last", async () => {
    const doc = await acquireDoc("n1");
    doc.getText("t").insert(0, "一");
    await flushed();
    const first = await updatedAt();
    await releaseDoc("n1");

    const again = await acquireDoc("n1");
    expect(again).not.toBe(doc);
    again.getText("t").insert(0, "二");
    await flushed();
    expect(await updatedAt()).toBe(first + FLUSH_MS);
  });
});
