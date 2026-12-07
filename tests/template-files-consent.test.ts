import "fake-indexeddb/auto";
import { beforeEach, expect, test } from "vitest";
import * as Y from "yjs";
import { db, resetLocalData } from "@/lib/db";
import { refFor } from "@/lib/media/attachments";
import { acquireDoc, flushDoc, releaseDoc } from "@/lib/sync/docs";
import { FRAGMENT } from "@/lib/sync/ydoc";
import { applyTemplate, fillFromTemplate } from "@/lib/templates";
import { plainCopyConsented } from "@/lib/vault/plain-consent";
import type { Attachment, Note } from "@/lib/types";
import { seedInbox, zero } from "./helpers/seed";

/*
 * A locked template applied to a note: its own files were brought in by
 * someone here choosing it, as a paste from it would, so the note may have
 * copies of its own of them (lib/vault/plain-consent). Not of a file the
 * template merely shows: the server can make a note show any file.
 */

const note = (noteId: string, over: Partial<Note> = {}): Note => ({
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
  ...over,
});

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

/** A body showing these files as image blocks. */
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

beforeEach(async () => {
  await resetLocalData();
  await seedInbox();
  await db().notes.bulkPut([note("tpl"), note("other", { locked: true }), note("target")]);
  await db().attachments.bulkPut([file("own", "tpl"), file("shown", "other")]);
  await writeImages("tpl", ["own", "shown"]);
});

const lockTemplate = () => db().notes.update("tpl", { locked: true });

test("applied to a note: the locked template's own files may be copied there, not one it only shows", async () => {
  await lockTemplate();
  await applyTemplate("target", "tpl", { withTitle: false });
  expect(await plainCopyConsented("target", "own")).toBe(true);
  expect(await plainCopyConsented("target", "shown")).toBe(false);
});

test("a new note filled from it: the same", async () => {
  await lockTemplate();
  await fillFromTemplate("target", "tpl");
  expect(await plainCopyConsented("target", "own")).toBe(true);
  expect(await plainCopyConsented("target", "shown")).toBe(false);
});

test("a template that is not locked lets nothing: its files are plain, or another note's", async () => {
  await applyTemplate("target", "tpl", { withTitle: false });
  expect(await plainCopyConsented("target", "own")).toBe(false);
});

test("a locked template whose sealed body is not here yet lets nothing: what is here is from before its lock", async () => {
  await db().notes.update("tpl", { locked: true, keyEpoch: 1 });
  await applyTemplate("target", "tpl", { withTitle: false }).catch(() => {});
  expect(await plainCopyConsented("target", "own")).toBe(false);
});
