import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { toArrayBuffer } from "@/lib/bytes";
import { ctx } from "@/lib/crypto/context";
import { seal } from "@/lib/crypto/primitives";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import type { PreparedImage } from "@/lib/media/compress";
import { refFor, revokeResolvedUrls } from "@/lib/media/attachments";
import { acquireDoc, flushDoc, releaseDoc, withDetachedDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT, attachmentRefs } from "@/lib/sync/ydoc";
import type { Attachment } from "@/lib/types";
import { forgetSealedIndex } from "@/lib/vault/record-writes";
import { forgetAllSealedFiles, recordKeyOf, sealedFilesIn } from "@/lib/vault/sealed-record";
import { fakeConvex } from "./helpers/fake-convex";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

const h = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("@/lib/media/compress", async (original) => ({
  ...(await original<typeof import("@/lib/media/compress")>()),
  prepareImage: h.prepare,
}));

import { convertImages } from "@/lib/media/convert-images";

/*
 * An image in a locked note written again as a smaller copy: the copy is the
 * note's own in its sealed record (vault/sealed-record), written in the edit
 * that points the note at it.
 */

const storage = new Map<string, ArrayBuffer>();
const made = new Map<string, Blob>();
let nextUrl = 0;

/** jsdom's Blob does not survive fake-indexeddb, so a labelled stand-in is stored. */
const stored = (size: number, type: string, label: string) =>
  ({ size, type, label }) as unknown as Blob;

beforeEach(async () => {
  await resetLocalData();
  forgetAllSealedFiles();
  await forgetSealedIndex();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  storage.clear();
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:test/${nextUrl++}`;
    made.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const blob = made.get(url);
      if (blob) return new Response(blob);
      const bytes = storage.get(url);
      if (!bytes) return new Response("missing", { status: 404 });
      return new Response(bytes.slice(0));
    }),
  );
  h.prepare.mockReset().mockImplementation(async (): Promise<PreparedImage> => ({
    // Smaller than whatever the original comes to here.
    blob: stored(1, "image/webp", "webp"),
    mime: "image/webp",
    width: 10,
    height: 10,
  }));
  (await prepareVault("correct horse battery staple", FAST_ARGON)).adopt();
});

afterEach(() => {
  vault.lock();
  revokeResolvedUrls();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a copy of a locked note's image: in the note's record, in the edit that points the note at it", async () => {
  const folderId = await createFolder({ parentId: null, name: "仕事" });
  await db().folders.update(folderId, { locked: true });
  const noteId = await createNote({ folderId });
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    const image = new Y.XmlElement("image");
    image.setAttribute("url", refFor("shot"));
    container.insert(0, [image]);
    group.insert(0, [container]);
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
  // As the server has it: nothing left to send.
  await db().outbox.clear();

  const { key, wrapped } = await vault.createAttachmentKey("shot");
  const body = await seal(key, new Uint8Array(1_000), ctx.attachmentBody("shot"));
  const meta = await seal(
    key,
    new TextEncoder().encode(JSON.stringify({ name: "shot.png", mime: "image/png", noteId })),
    ctx.attachmentMeta("shot"),
  );
  storage.set("https://storage.test/shot", toArrayBuffer(body.ct));
  await db().attachments.put({
    attachmentId: "shot",
    noteId,
    status: "committed",
    bytes: 1_000,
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
  } as Attachment);

  const server = fakeConvex({
    "attachments:urls": (args) =>
      Object.fromEntries(
        (args.attachmentIds as string[]).map((id) => [id, `https://storage.test/${id}`]),
      ),
    "attachments:usedBy": (args) =>
      Object.fromEntries((args.attachmentIds as string[]).map((id) => [id, [noteId]])),
    "attachments:markReplaced": (args) => ({
      status: "ok",
      marked: (args.replaced as unknown[]).length,
    }),
  });
  const report = await convertImages({
    client: server.client,
    files: [
      {
        attachmentId: "shot",
        noteId,
        bytes: 1_000,
        mime: "image/png",
        name: "shot.png",
        locked: true,
        usedBy: [noteId],
      },
    ],
    allowance: {
      quotaBytes: 100_000_000,
      usedBytes: 0,
      reservedBytes: 0,
      limits: { maxImageBytes: 5_000_000 },
    },
    upload: async () => "committed",
  });
  expect(report).toMatchObject({ converted: 1, failed: 0 });

  const [copy] = await withDetachedDoc(noteId, (d) => attachmentRefs(d));
  expect(copy).not.toBe("shot");
  const recordKey = await recordKeyOf((await db().notes.get(noteId))!);
  expect(await withDetachedDoc(noteId, (d) => sealedFilesIn(d, recordKey))).toContain(copy);
});
