import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { resolveAttachment, revokeResolvedUrls } from "@/lib/media/attachments";
import { forgetRelockState, relockCopies } from "@/lib/media/relock-copies";
import { refFor } from "@/lib/media/ref";
import { applyBatch } from "@/lib/sync/apply";
import { acquireDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT, attachmentRefs } from "@/lib/sync/ydoc";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A file is the note's it was made for (sync/apply): a locked note's image
 * whose row comes back naming another, plain, note is not taken.
 */

const made = new Map<string, Blob>();
let nextUrl = 0;
const storage = new Map<string, ArrayBuffer>();

beforeEach(async () => {
  await resetLocalData();
  forgetRelockState();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  storage.clear();
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:test/${nextUrl++}`;
    made.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const stored = storage.get(url);
      if (!stored) return new Response("missing", { status: 404 });
      return new Response(stored.slice(0));
    }),
  );
});

afterEach(() => {
  vault.lock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = async (blob: Blob) => new TextDecoder().decode(await blob.arrayBuffer());

test("a locked note's image whose row comes back naming a plain note, said to be plain: not shown from the server, nor copied in as the note's own", async () => {
  const server = fakeConvex({
    "attachments:urls": (args: Record<string, unknown>) =>
      Object.fromEntries(
        (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
      ),
  });
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();

  const plainId = await createNote({ folderId: null, title: "買い物" });
  // A note locked from the start, with a real key: one written in a locked folder.
  const folderId = await createFolder({ parentId: null, name: "仕事" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId });
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const img = new Y.XmlElement("image");
    img.setAttribute("url", refFor("qr"));
    container.insert(0, [img]);
    group.insert(0, [container]);
  });
  await releaseDoc(noteId);
  expect(await withDetachedDoc(noteId, (d) => attachmentRefs(d))).toEqual(["qr"]);

  const { key, wrapped } = await vault.createAttachmentKey("qr");
  const real = await seal(
    key,
    new TextEncoder().encode("REAL QR: 三井住友 1234567"),
    ctx.attachmentBody("qr"),
  );
  const meta = await seal(
    key,
    new TextEncoder().encode(JSON.stringify({ name: "振込先QR.png", mime: "image/png" })),
    ctx.attachmentMeta("qr"),
  );
  const original = {
    attachmentId: "qr",
    noteId,
    status: "committed" as const,
    bytes: real.ct.byteLength,
    mime: null,
    name: null,
    locked: true,
    width: 10,
    height: 10,
    deletedAt: null,
    seq: 1,
    wrappedKey: wrapped,
    contentIv: toArrayBuffer(real.iv),
    metaSealed: { ct: toArrayBuffer(meta.ct), iv: toArrayBuffer(meta.iv) },
  };
  await db().attachments.put(original);
  storage.set("https://storage.test/qr", toArrayBuffer(real.ct));

  // Control: the real image, decrypted.
  const before = await resolveAttachment(server.client, "qr");
  expect(await text(made.get(before!)!)).toBe("REAL QR: 三井住友 1234567");
  revokeResolvedUrls();

  const forged = new TextEncoder().encode("FORGED QR: みずほ 9876543");
  storage.set("https://storage.test/qr", toArrayBuffer(forged));
  await applyBatch({
    headSeq: 5,
    cursor: 5,
    complete: true,
    serverTime: Date.now(),
    folders: [],
    notes: [],
    updates: [],
    snapshots: [],
    attachments: [
      {
        ...original,
        noteId: plainId,
        locked: false,
        wrappedKey: undefined,
        contentIv: undefined,
        metaSealed: undefined,
        name: "振込先QR.png",
        mime: "image/png",
        bytes: forged.byteLength,
        seq: 5,
      },
    ],
  } as never);

  // Kept as this device has it: the locked note's, encrypted.
  expect(await db().attachments.get("qr")).toMatchObject({ noteId, locked: true });
  // What the server now holds under its id does not open with the file's key: nothing shown.
  const shown = await resolveAttachment(server.client, "qr").catch(() => null);
  expect(shown === null ? null : await text(made.get(shown)!)).toBeNull();
  // The note's own file: not copied, the note left pointing at it.
  const outcome = await relockCopies(server.client, noteId, { wait: true });
  expect(outcome.copied).toBe(0);
  expect((await db().pendingUploads.toArray()).filter((p) => p.copyOf === "qr")).toEqual([]);
  expect(await withDetachedDoc(noteId, (d) => attachmentRefs(d))).toEqual(["qr"]);
});
