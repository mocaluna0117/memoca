import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { REF_PREFIX } from "@/lib/media/ref";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { createNote } from "@/lib/sync/mutations";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { lockNote, unlockNote } from "@/lib/vault/actions";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * Unlocking sends a locked note's files up decrypted. If the unlock stops
 * short, none of them may stay in storage with the note still locked: every
 * file is read and opened before any is sent, and what was sent for an
 * unlock that never reached the server is let go of (one the server
 * refuses, it lets go of itself: convex/vault.test.ts).
 */

const UPLOAD = "https://upload.test/u";
const storage = new Map<string, ArrayBuffer>();
const urlOf = (id: string) => `https://storage.test/${id}`;
const posted: string[] = [];

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  storage.clear();
  posted.length = 0;
});

afterEach(() => {
  vault.lock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function blobText(body: unknown): Promise<string> {
  const blob = body as Blob;
  if (typeof blob.arrayBuffer === "function")
    return new TextDecoder().decode(await blob.arrayBuffer());
  return await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
}

function serve(failing: Set<string>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === UPLOAD) {
        posted.push(await blobText(init?.body));
        return new Response(JSON.stringify({ storageId: `s${posted.length}` }));
      }
      const id = url.slice("https://storage.test/".length);
      if (failing.has(id)) throw new TypeError("network went");
      const stored = storage.get(url);
      if (!stored) throw new TypeError("network");
      return new Response(stored.slice(0));
    }),
  );
}

/** A file kept encrypted, as the server holds it: `sealedAs`, the note its sealed meta names (none, as files sealed before it did). */
async function sealedFile(attachmentId: string, noteId: string, text: string, sealedAs?: string) {
  const { key, wrapped } = await vault.createAttachmentKey(attachmentId);
  const body = await seal(key, new TextEncoder().encode(text), ctx.attachmentBody(attachmentId));
  const meta = await seal(
    key,
    new TextEncoder().encode(
      JSON.stringify({ name: `${attachmentId}.jpg`, mime: "image/jpeg", noteId: sealedAs }),
    ),
    ctx.attachmentMeta(attachmentId),
  );
  await db().attachments.put({
    attachmentId,
    noteId,
    status: "committed",
    bytes: body.ct.byteLength,
    mime: null,
    name: null,
    locked: true,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
    wrappedKey: wrapped,
    contentIv: toArrayBuffer(body.iv),
    metaSealed: { ct: toArrayBuffer(meta.ct), iv: toArrayBuffer(meta.iv) },
  });
  storage.set(urlOf(attachmentId), toArrayBuffer(body.ct));
}

/** A locked note showing these files (as image blocks), its own two among them. */
async function lockedNoteWithFiles(
  server: ReturnType<typeof fakeConvex>,
  shows: string[] = ["att-1", "att-2"],
) {
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
  const noteId = await createNote({ folderId: null, title: "書類" });
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText("passport and bank statement")]);
    container.insert(0, [para]);
    group.insert(0, [container]);
    for (const attachmentId of shows) {
      const holder = new Y.XmlElement("blockContainer");
      const image = new Y.XmlElement("image");
      image.setAttribute("url", `${REF_PREFIX}${attachmentId}`);
      holder.insert(0, [image]);
      group.insert(group.length, [holder]);
    }
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
  for (const row of await db().updates.where("noteId").equals(noteId).toArray()) {
    await db().updates.put({ ...row, pushed: 1, seq: 1 });
  }
  await db().notes.update(noteId, { lastUpdateSeq: 1 });
  await db().bodies.update(noteId, { throughSeq: 1 });
  await db().outbox.clear();
  expect((await lockNote(server.client, noteId)).status).toBe("ok");
  await sealedFile("att-1", noteId, "PASSPORT SCAN bytes");
  await sealedFile("att-2", noteId, "BANK STATEMENT bytes");
  return noteId;
}

const handlers = (unlock: () => unknown) => ({
  "vault:lockNote": () => ({ status: "ok" }),
  "attachments:urls": (args: Record<string, unknown>) =>
    Object.fromEntries((args.attachmentIds as string[]).map((id) => [id, urlOf(id)])),
  "notes:snapshotUploadUrl": () => UPLOAD,
  "notes:discardUploads": () => null,
  "vault:unlockNote": unlock,
});

test("a file that cannot be fetched stops the unlock before anything goes up decrypted", async () => {
  const server = fakeConvex(handlers(() => ({ status: "ok" })));
  const noteId = await lockedNoteWithFiles(server);
  serve(new Set(["att-2"]));

  await expect(unlockNote(server.client, noteId)).rejects.toThrow("network went");
  expect(posted).toEqual([]);
  expect(server.callsTo("vault:unlockNote")).toHaveLength(0);
  expect((await db().notes.get(noteId))!.locked).toBe(true);
});

test("an unlock that never reaches the server has what it sent let go of", async () => {
  const server = fakeConvex(
    handlers(() => {
      throw new TypeError("connection lost");
    }),
  );
  const noteId = await lockedNoteWithFiles(server);
  serve(new Set());

  await expect(unlockNote(server.client, noteId)).rejects.toThrow("connection lost");
  expect(posted).toEqual(["PASSPORT SCAN bytes", "BANK STATEMENT bytes"]);
  expect(server.callsTo("notes:discardUploads").map((call) => call.args)).toEqual([
    { storageIds: ["s1", "s2"] },
  ]);
  expect((await db().notes.get(noteId))!.locked).toBe(true);
});

test("only the files the note shows, and not one sealed as another note's, go up decrypted", async () => {
  const server = fakeConvex(handlers(() => ({ status: "ok" })));
  const noteId = await lockedNoteWithFiles(server, ["att-1", "att-2", "elsewhere"]);
  // Said to be this note's: one it does not show, and one it shows sealed as another note's.
  await sealedFile("unshown", noteId, "DIARY SCAN bytes");
  await sealedFile("elsewhere", noteId, "CONTRACT bytes", "another-note");
  serve(new Set());

  expect(await unlockNote(server.client, noteId)).toEqual({ status: "ok" });
  expect(posted.filter((text) => text.endsWith("bytes")).sort()).toEqual([
    "BANK STATEMENT bytes",
    "PASSPORT SCAN bytes",
  ]);
  const [call] = server.callsTo("vault:unlockNote");
  expect(
    (call!.args.attachments as { attachmentId: string }[]).map((a) => a.attachmentId).sort(),
  ).toEqual(["att-1", "att-2"]);
});
