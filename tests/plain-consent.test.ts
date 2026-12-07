import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { lockNote } from "@/lib/vault/actions";
import { addSealedFiles, recordKeyOf, sealFiles } from "@/lib/vault/sealed-record";
import { watchCarriedFiles } from "@/components/editor/carried-files";
import {
  CARRIED_MS,
  consentToBrought,
  consentToPlainCopies,
  noteCopiedFrom,
  plainCopyConsented,
} from "@/lib/vault/plain-consent";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A note that is not locked is given a plaintext copy of a file kept
 * encrypted only as someone on this device said (lib/vault/plain-consent).
 * Locking a note says so for the notes that show its files: the server held
 * them in plaintext until then.
 */

const UPLOAD = "https://upload.test/u";
const urlOf = (id: string) => `https://storage.test/${id}`;

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === UPLOAD) return new Response(JSON.stringify({ storageId: "s1" }));
      return new Response(new TextEncoder().encode("picture bytes"));
    }),
  );
});

afterEach(() => {
  vault.lock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** An ordinary note with a picture of its own, all of it sent. */
async function noteWithPicture(): Promise<string> {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const noteId = await createNote({ folderId: null, title: "旅行" });
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const image = new Y.XmlElement("image");
    image.setAttribute("url", "memoca://att/pic");
    container.insert(0, [image]);
    group.insert(0, [container]);
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    await db().updates.put({ ...row, pushed: 1, seq: 1 });
  }
  await db().notes.update(noteId, { lastUpdateSeq: 1 });
  await db().bodies.update(noteId, { throughSeq: 1 });
  await db().outbox.clear();
  await db().attachments.put({
    attachmentId: "pic",
    noteId,
    status: "committed",
    bytes: 13,
    mime: "image/jpeg",
    name: "pic.jpg",
    locked: false,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
  });
  return noteId;
}

const server = (lock: () => unknown, shownBy: (noteId: string) => string[]) => {
  let noteId = "";
  const convex = fakeConvex({
    "vault:lockNote": lock,
    "attachments:urls": (args) =>
      Object.fromEntries((args.attachmentIds as string[]).map((id) => [id, urlOf(id)])),
    "notes:snapshotUploadUrl": () => UPLOAD,
    "attachments:usedBy": (args) =>
      Object.fromEntries((args.attachmentIds as string[]).map((id) => [id, shownBy(noteId)])),
  });
  return { convex, of: (id: string) => (noteId = id) };
};

test("a lock lets the other notes that show its files be given plaintext copies, here", async () => {
  const { convex, of } = server(
    () => ({ status: "ok" }),
    (noteId) => [noteId, "other"],
  );
  const noteId = of(await noteWithPicture());
  expect((await lockNote(convex.client, noteId)).status).toBe("ok");
  expect(convex.callsTo("attachments:usedBy").map((call) => call.args.attachmentIds)).toEqual([
    ["pic"],
  ]);
  // While the file has the key this lock made for it, and only then: the
  // server could name another locked note's file as this note's, and put
  // that file's own row (its own key) back after.
  // The key as the lock sent it, which the file's row comes back with.
  const [locked] = convex.callsTo("vault:lockNote");
  const sealed = (locked!.args.attachments as { wrappedKey: { ct: ArrayBuffer } }[])[0]!.wrappedKey;
  expect(await plainCopyConsented("other", "pic", sealed)).toBe(true);
  expect(await plainCopyConsented("other", "pic")).toBe(false);
  expect(await plainCopyConsented("other", "pic", { ct: new Uint8Array(48).buffer })).toBe(false);
  // Not the note locked: it never has a plaintext copy.
  expect(await plainCopyConsented(noteId, "pic", sealed)).toBe(false);
});

test("a lock that does not go through lets nothing", async () => {
  const { convex, of } = server(
    () => ({ status: "rejected", reason: "epochMismatch" }),
    (noteId) => [noteId, "other"],
  );
  const noteId = of(await noteWithPicture());
  expect((await lockNote(convex.client, noteId)).status).toBe("failed");
  expect(convex.callsTo("attachments:usedBy")).toHaveLength(0);
  expect(await plainCopyConsented("other", "pic")).toBe(false);
});

test("what a note may have is kept per note, the newest 500 at most", async () => {
  await consentToPlainCopies("n", Array.from({ length: 520 }, (_, i) => `f${i}`));
  expect(await plainCopyConsented("n", "f0")).toBe(false);
  expect(await plainCopyConsented("n", "f519")).toBe(true);
  await consentToPlainCopies("n", ["f0"]);
  expect(await plainCopyConsented("n", "f0")).toBe(true);
  expect(await plainCopyConsented("m", "f0")).toBe(false);
});

/** A file of a note, as this device has its row. */
async function fileOf(attachmentId: string, noteId: string) {
  await db().attachments.put({
    attachmentId,
    noteId,
    status: "committed",
    bytes: 13,
    mime: null,
    name: null,
    locked: true,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
  });
}

/** A note locked from the start, with a real key, whose sealed record says these files are its own. */
async function lockedWith(files: string[]): Promise<string> {
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId, title: "日記" });
  const recordKey = await recordKeyOf((await db().notes.get(noteId))!);
  const sealed = await sealFiles(recordKey, files);
  const doc = await acquireDoc(noteId);
  addSealedFiles(doc, sealed);
  await flushDoc(noteId);
  await releaseDoc(noteId);
  return noteId;
}

async function twoNotes() {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const diary = await lockedWith(["passport"]);
  const shopping = await createNote({ folderId: null, title: "買い物" });
  await fileOf("passport", diary);
  return { diary, shopping };
}

test("a file brought from the locked note it belongs to, copied there a moment ago, may be copied", async () => {
  const { diary, shopping } = await twoNotes();
  await noteCopiedFrom(diary);
  expect(await consentToBrought(shopping, ["passport", "passport"])).toBe(1);
  expect(await plainCopyConsented(shopping, "passport")).toBe(true);
});

test("not one whose row names the locked note but its sealed record does not: the row is the server's to write", async () => {
  const { diary, shopping } = await twoNotes();
  // Another locked note's file, its row pointed at the diary.
  await fileOf("visa", diary);
  await noteCopiedFrom(diary);
  expect(await consentToBrought(shopping, ["visa", "passport"])).toBe(1);
  expect(await plainCopyConsented(shopping, "visa")).toBe(false);
  expect(await plainCopyConsented(shopping, "passport")).toBe(true);
});

test("nothing with the vault closed: the record cannot be read", async () => {
  const { diary, shopping } = await twoNotes();
  await noteCopiedFrom(diary);
  vault.lock();
  expect(await consentToBrought(shopping, ["passport"])).toBe(0);
});

test("not one copied in a note that only shows it, as one the server made it show", async () => {
  const { shopping } = await twoNotes();
  const other = await createNote({ folderId: null, title: "メモ" });
  // Cut there and pasted back, or into another note.
  await noteCopiedFrom(shopping);
  expect(await consentToBrought(shopping, ["passport"])).toBe(0);
  expect(await consentToBrought(other, ["passport"])).toBe(0);
  expect(await plainCopyConsented(shopping, "passport")).toBe(false);
  expect(await plainCopyConsented(other, "passport")).toBe(false);
});

test("nor one from outside Memoca, from a note not locked, or from a while ago", async () => {
  const { diary, shopping } = await twoNotes();
  await noteCopiedFrom(null);
  expect(await consentToBrought(shopping, ["passport"])).toBe(0);

  // Copied from a note not locked: its own file is plain, never copied anyway.
  await db().notes.update(diary, { locked: false });
  await noteCopiedFrom(diary);
  expect(await consentToBrought(shopping, ["passport"])).toBe(0);

  await db().notes.update(diary, { locked: true });
  await noteCopiedFrom(diary);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + CARRIED_MS + 1);
  expect(await consentToBrought(shopping, ["passport"])).toBe(0);
  expect(await plainCopyConsented(shopping, "passport")).toBe(false);
});

test("the window notes each copy by the note it was made in, and each paste into a note", async () => {
  const { diary, shopping } = await twoNotes();
  const stop = watchCarriedFiles();
  try {
    const editorOf = (noteId: string) => {
      const root = document.createElement("div");
      root.setAttribute("data-memoca-note", noteId);
      const line = document.createElement("p");
      line.textContent = "x";
      root.append(line);
      document.body.append(root);
      return line;
    };
    const inDiary = editorOf(diary);
    const inShopping = editorOf(shopping);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    const paste = (target: Element, html: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { types: ["blocknote/html"], getData: () => html },
      });
      target.dispatchEvent(event);
    };
    const html = '<div data-url="memoca://att/passport"></div>';

    // Cut in the note that shows it and pasted back: nothing.
    inShopping.dispatchEvent(new Event("cut", { bubbles: true }));
    await settle();
    paste(inShopping, html);
    await settle();
    expect(await plainCopyConsented(shopping, "passport")).toBe(false);

    // Copied in the locked note it belongs to: let.
    inDiary.dispatchEvent(new Event("copy", { bubbles: true }));
    await settle();
    paste(inShopping, html);
    await settle();
    expect(await plainCopyConsented(shopping, "passport")).toBe(true);

    // A copy anywhere else (the title, another app's page here) undoes it for what follows.
    document.body.dispatchEvent(new Event("copy", { bubbles: true }));
    await settle();
    expect(await db().meta.get(META.plainCarried)).toMatchObject({ value: null });
  } finally {
    stop();
    document.body.replaceChildren();
  }
});
