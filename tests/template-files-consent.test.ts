import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as Y from "yjs";
import { prepareVault, vault } from "@/lib/crypto/vault";
import { db, resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { refFor } from "@/lib/media/attachments";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { createFolder, createNote } from "@/lib/sync/mutations";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { applyTemplate, fillFromTemplate } from "@/lib/templates";
import { plainCopyConsented } from "@/lib/vault/plain-consent";
import { addSealedFiles, recordKeyOf, sealFiles } from "@/lib/vault/sealed-record";
import type { Attachment } from "@/lib/types";
import { FAST_ARGON, seedInbox } from "./helpers/seed";

/*
 * A locked template applied to a note: its own files were brought in by
 * someone here choosing it, as a paste from it would, so the note may have
 * copies of its own of them (lib/vault/plain-consent). Its own by its sealed
 * record: not a file it merely shows, nor one whose row names it, both the
 * server's to write.
 */

const file = (attachmentId: string, noteId: string): Attachment => ({
  attachmentId,
  noteId,
  status: "committed",
  bytes: 400,
  mime: "image/webp",
  name: "a.webp",
  locked: true,
  width: 400,
  height: 300,
  deletedAt: null,
  seq: 1,
});

/** Lines of image blocks showing these files, written into a note. */
async function writeImages(noteId: string, ids: string[]) {
  const doc = await acquireDoc(noteId);
  doc.transact(() => {
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(FRAGMENT).insert(0, [group]);
    for (const id of ids) {
      const container = new Y.XmlElement("blockContainer");
      container.setAttribute("id", id);
      group.insert(group.length, [container]);
      const image = new Y.XmlElement("image");
      image.setAttribute("url", refFor(id));
      container.insert(0, [image]);
    }
  });
  await flushDoc(noteId);
  await releaseDoc(noteId);
}

let template = "";
let target = "";

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.pinPlacesPulled, true);
  await seedInbox();
  (await prepareVault("パスワード", FAST_ARGON)).adopt();
  // A template in a locked folder: locked, with a real key.
  const folderId = await createFolder({ parentId: null, name: "金庫" });
  await db().folders.update(folderId, { locked: true });
  template = await createNote({ folderId, title: "ひな形" });
  target = await createNote({ folderId: null, title: "今日" });
  await db().notes.put({ ...(await db().notes.get(template))!, noteId: "other", title: "別" });
  // Its own file, by its sealed record; one another note owns; one whose row the server pointed at it.
  const doc = await acquireDoc(template);
  addSealedFiles(
    doc,
    await sealFiles(await recordKeyOf((await db().notes.get(template))!), ["own"]),
  );
  await flushDoc(template);
  await releaseDoc(template);
  await db().attachments.bulkPut([
    file("own", template),
    file("shown", "other"),
    file("forged", template),
  ]);
  await writeImages(template, ["own", "shown", "forged"]);
});

afterEach(() => {
  vault.lock();
});

test("applied to a note: the locked template's own files may be copied there, not one it only shows or whose row names it", async () => {
  await applyTemplate(target, template, { withTitle: false });
  expect(await plainCopyConsented(target, "own")).toBe(true);
  expect(await plainCopyConsented(target, "shown")).toBe(false);
  expect(await plainCopyConsented(target, "forged")).toBe(false);
});

test("a new note filled from it: the same", async () => {
  await fillFromTemplate(target, template);
  expect(await plainCopyConsented(target, "own")).toBe(true);
  expect(await plainCopyConsented(target, "forged")).toBe(false);
});

test("a template that is not locked lets nothing: its files are plain, or another note's", async () => {
  await db().notes.update(template, { locked: false });
  await applyTemplate(target, template, { withTitle: false }).catch(() => {});
  expect(await plainCopyConsented(target, "own")).toBe(false);
});

test("a locked template whose sealed body is not here yet lets nothing, written in here or not", async () => {
  // Locked again elsewhere: its new sealed body not here.
  const note = (await db().notes.get(template))!;
  const { wrapped } = await vault.createNoteKey(template, note.keyEpoch + 1);
  await db().notes.put({ ...note, keyEpoch: note.keyEpoch + 1, wrappedKey: wrapped });
  await applyTemplate(target, template, { withTitle: false }).catch(() => {});
  expect(await plainCopyConsented(target, "own")).toBe(false);
  // A save here is not that body.
  const doc = await acquireDoc(template);
  doc.getMap("scratch").set("typed", 1);
  await flushDoc(template);
  await releaseDoc(template);
  await applyTemplate(target, template, { withTitle: false }).catch(() => {});
  expect(await plainCopyConsented(target, "own")).toBe(false);
});
