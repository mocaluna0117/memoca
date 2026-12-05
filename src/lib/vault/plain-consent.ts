import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { REF_PREFIX } from "@/lib/media/ref";

/** Kept per note, at most this many files each: the newest stay. */
const MAX_PER_NOTE = 500;

/** How long after a copy in a locked note its files may be pasted with leave to copy them. */
export const CARRIED_MS = 10 * 60_000;

type Consent = Record<string, string[]>;

/** The note the last copy, cut or drag on this device was made in, and when. */
type Carried = { noteId: string; at: number } | null;

/**
 * Which files kept encrypted a note that is not locked may be given its own
 * plaintext copy of (lib/media/relock-copies plainCopies), as this device
 * was told: by someone here bringing them in from the locked note they
 * belong to (see {@link consentToBrought}), locking that note while this one
 * showed them, or saying yes when the note asks.
 *
 * Never from anything synced. What a note's document refers to is the
 * server's to write: a copy made for a reference it wrote would hand it the
 * file decrypted. So this is kept on this device only, and a note asks
 * before copying a file nobody here brought into it.
 */
export async function consentToPlainCopies(
  noteId: string,
  attachmentIds: Iterable<string>,
): Promise<void> {
  const added = [...new Set(attachmentIds)];
  if (added.length === 0) return;
  const database = db();
  // Another window may be adding at the same time.
  await database.transaction("rw", database.meta, async () => {
    const all = await getMeta<Consent>(META.plainConsent, {});
    const had = all[noteId] ?? [];
    const next = [...had.filter((id) => !added.includes(id)), ...added].slice(-MAX_PER_NOTE);
    await setMeta(META.plainConsent, { ...all, [noteId]: next });
  });
}

/** Whether this device was told a note may have a plaintext copy of this file. */
export async function plainCopyConsented(noteId: string, attachmentId: string): Promise<boolean> {
  const all = await getMeta<Consent>(META.plainConsent, {});
  return all[noteId]?.includes(attachmentId) ?? false;
}

/**
 * Notes where a copy, cut or drag was made on this device, in any window:
 * the note's id, or null for anywhere else. Every one is noted, so what is
 * pasted next is known to have come from there, or from outside Memoca.
 */
export async function noteCopiedFrom(noteId: string | null): Promise<void> {
  const carried: Carried = noteId ? { noteId, at: Date.now() } : null;
  await setMeta(META.plainCarried, carried);
}

/**
 * After something was pasted or dropped into a note: lets it have
 * plaintext copies of the files it brought that belong to a locked note the
 * last copy, cut or drag here was made in, a moment ago. Those were taken
 * from that note's own content, which only the vault can write. A file the
 * copy was made beside (in a note that merely shows it) is not: the server
 * can make a note show any file. Returns how many were let.
 */
export async function consentToBrought(noteId: string, brought: string[]): Promise<number> {
  if (brought.length === 0) return 0;
  const carried = await getMeta<Carried>(META.plainCarried, null);
  if (!carried || Date.now() - carried.at > CARRIED_MS) return 0;
  const database = db();
  const source = await database.notes.get(carried.noteId);
  if (!source?.locked || source.purged) return 0;
  const rows = await database.attachments.bulkGet([...new Set(brought)]);
  const own = rows.flatMap((row) =>
    row && row.noteId === carried.noteId && row.deletedAt === null ? [row.attachmentId] : [],
  );
  await consentToPlainCopies(noteId, own);
  return own.length;
}

/** The files referred to in what was pasted or dropped, by their ids. */
export function refsIn(data: DataTransfer | null): string[] {
  if (!data) return [];
  const found = new Set<string>();
  const pattern = new RegExp(`${REF_PREFIX.replace(/[/.]/g, "\\$&")}([A-Za-z0-9_-]+)`, "g");
  for (const type of data.types) {
    if (type === "Files") continue;
    for (const match of data.getData(type).matchAll(pattern)) found.add(match[1]!);
  }
  return [...found];
}
