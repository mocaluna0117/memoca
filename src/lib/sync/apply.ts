"use client";

import type { FunctionReturnType } from "convex/server";
import type { api } from "@convex/_generated/api";
import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { ZERO_STAMP, isNewer } from "@/lib/hlc";
import { purgeMediaCache } from "@/lib/media/media-cache";
import { rememberPurgedTab, stashUnsent } from "@/lib/quick/rescue-stash";
import type { Folder, Note } from "@/lib/types";
import { dropIntents } from "@/lib/vault/lock-intents";
import { openUnsentSealed } from "@/lib/vault/unsent-sealed";
import {
  heldInBatch,
  heldUnlocks,
  holdUnlock,
  letGoHeld,
  lockMarks,
  markDeletedLocked,
  unlocksToHold,
} from "@/lib/vault/unlock-proof";

/** `null` is the signed-out case, which never reaches {@link applyBatch}. */
export type PullBatch = NonNullable<FunctionReturnType<typeof api.sync.pull>>;
type RemoteFolder = PullBatch["folders"][number];
type RemoteNote = PullBatch["notes"][number];

/** Yjs updates that arrived from a peer and still need applying to open docs. */
export type IncomingUpdate = {
  noteId: string;
  keyEpoch: number;
  data: Uint8Array;
  iv?: Uint8Array;
};

export type ApplyResult = {
  /** Notes whose stored body is behind and should be fetched. */
  needBodies: string[];
  /** Notes whose key epoch changed, so their local document must be rebuilt. */
  reload: string[];
  incoming: IncomingUpdate[];
  /**
   * Notes new here, or whose name or folder the batch changed: the only ones
   * that can clash with another's name in a folder (lib/note-titles), which
   * is settled after a batch. Not every batch: each push of this device's
   * own edits comes back as one, with its note's row at most.
   */
  renamed: string[];
  /** Quick note tabs deleted for good, put into another elsewhere, with what this device wrote in them kept (lib/quick/rescue-stash). */
  rescued: string[];
  /** Notes some of this device's own edits of came back from the server in this batch: the server has them now. */
  echoed: string[];
};

/**
 * Field-group last-writer-wins, applied locally with the same rule the server
 * uses.
 *
 * Without this, an incoming row would briefly stomp an edit this device has
 * made but not yet pushed, and the user would watch their rename flicker back.
 */
function mergeFolder(local: Folder, remote: RemoteFolder): Folder {
  const next: Folder = { ...local };
  if (isNewer(remote.ts.name, local.ts.name)) {
    next.name = remote.name;
    next.nameSealed = remote.nameSealed;
    next.icon = remote.icon;
    next.ts = { ...next.ts, name: remote.ts.name };
  }
  if (isNewer(remote.ts.place, local.ts.place)) {
    next.parentId = remote.parentId;
    next.sortKey = remote.sortKey;
    next.ts = { ...next.ts, place: remote.ts.place };
  }
  if (isNewer(remote.ts.trash, local.ts.trash)) {
    next.deletedAt = remote.deletedAt;
    next.ts = { ...next.ts, trash: remote.ts.trash };
  }
  if (isNewer(remote.ts.lock, local.ts.lock)) {
    next.locked = remote.locked;
    next.ts = { ...next.ts, lock: remote.ts.lock };
  }
  if (isNewer(remote.ts.pin ?? ZERO_STAMP, local.ts.pin ?? ZERO_STAMP)) {
    next.pinned = remote.pinned;
    next.ts = { ...next.ts, pin: remote.ts.pin };
  }
  next.system = remote.system;
  next.purged = remote.purged;
  next.seq = remote.seq;
  return next;
}

function mergeNote(local: Note, remote: RemoteNote): Note {
  const next: Note = { ...local };
  if (isNewer(remote.ts.title, local.ts.title)) {
    next.title = remote.title;
    next.titleSealed = remote.titleSealed;
    next.ts = { ...next.ts, title: remote.ts.title };
  }
  // The preview moves on its own stamp, so a body edit elsewhere updates the
  // list row without dragging that device's older title along with it.
  if (isNewer(remote.ts.preview ?? ZERO_STAMP, local.ts.preview ?? ZERO_STAMP)) {
    next.preview = remote.preview;
    next.ts = { ...next.ts, preview: remote.ts.preview };
  }
  if (isNewer(remote.ts.place, local.ts.place)) {
    next.folderId = remote.folderId;
    next.sortKey = remote.sortKey;
    next.ts = { ...next.ts, place: remote.ts.place };
  }
  if (isNewer(remote.ts.pin, local.ts.pin)) {
    next.pinned = remote.pinned;
    next.ts = { ...next.ts, pin: remote.ts.pin };
  }
  if (isNewer(remote.ts.pinPlace ?? ZERO_STAMP, local.ts.pinPlace ?? ZERO_STAMP)) {
    next.pinKey = remote.pinKey;
    next.ts = { ...next.ts, pinPlace: remote.ts.pinPlace };
  }
  if (isNewer(remote.ts.trash, local.ts.trash)) {
    next.deletedAt = remote.deletedAt;
    next.ts = { ...next.ts, trash: remote.ts.trash };
  }
  // Lock state is never a local guess: it comes with the wrapped key and the
  // epoch, which only the server transaction can hand out consistently, and
  // only ever raises (each lock and unlock by one). So it is taken only with
  // a later epoch than this device holds: a row from before a lock done
  // here, arriving after it, showed the note unlocked again; and one the
  // server turned back (an earlier epoch, the old key) was taken as it came.
  if (remote.keyEpoch > local.keyEpoch) {
    next.locked = remote.locked;
    next.keyEpoch = remote.keyEpoch;
    next.wrappedKey = remote.wrappedKey;
    next.lockOrigin = remote.lockOrigin;
    next.ts = { ...next.ts, lock: remote.ts.lock };
    if (remote.locked) {
      next.title = remote.title;
      next.titleSealed = remote.titleSealed;
      next.preview = null;
    }
  }
  next.purged = remote.purged;
  // The note row is not resent for every content change, so a row that arrives
  // later can still carry an older value than the update stream already gave us.
  next.lastUpdateSeq = Math.max(local.lastUpdateSeq, remote.lastUpdateSeq);
  next.snapshotSeq = Math.max(local.snapshotSeq, remote.snapshotSeq);
  if (remote.refsThroughSeq !== undefined) {
    next.refsThroughSeq = Math.max(local.refsThroughSeq ?? 0, remote.refsThroughSeq);
  }
  next.seq = remote.seq;
  next.updatedAt = Math.max(local.updatedAt, remote.updatedAt);
  return next;
}

/**
 * A note locked elsewhere, as the lock reaches this device: what it holds of
 * the note now, unsealed, is all it shows of it until the sealed body comes
 * (see hydrate), marked with the note's epoch after the lock. Marked as it is
 * now: nothing that comes after, whatever epoch it is said to be of, is what
 * it held before the lock.
 */
export async function markHeldBeforeLock(noteId: string, keyEpoch: number): Promise<void> {
  const database = db();
  // Put again whole: their bytes as they are.
  const held = await database.updates
    .where("noteId")
    .equals(noteId)
    .filter((update) => !update.iv)
    .toArray();
  await database.updates.bulkPut(held.map((update) => ({ ...update, beforeLock: keyEpoch })));
  const snapshot = await database.snapshots.get(noteId);
  if (snapshot && !snapshot.iv) await database.snapshots.put({ ...snapshot, beforeLock: keyEpoch });
}

const toNote = (remote: RemoteNote): Note => ({ ...remote });
const toFolder = (remote: RemoteFolder): Folder => ({ ...remote });

export async function applyBatch(
  batch: PullBatch,
  /** Unlocks to take as they come: proven already, or said by the person to be theirs (vault/unlock-proof). */
  taken: ReadonlySet<string> = new Set(),
): Promise<ApplyResult> {
  const database = db();
  // Unlocks of notes held locked here with no proof this vault opens: held,
  // and the note left as it is. Checked before the transaction, which
  // opening a proof with the vault would end.
  const proven = new Set<string>();
  const hold = await unlocksToHold(batch.notes, taken, proven);
  // What this device typed into a note unlocked elsewhere and has not sent,
  // sealed under the key the unlock leaves: opened while it is in hand.
  const unsealed = await openUnsentSealed(batch.notes, hold);
  // Locked notes deleted here (vault/unlock-proof lockMarks): read when first needed, and again after a purge.
  let marks: Record<string, number> | undefined;
  const needBodies = new Set<string>();
  const renamed: string[] = [];
  const rescued: string[] = [];
  const echoed = new Set<string>();
  const reload = new Set<string>();
  const incoming: IncomingUpdate[] = [];
  // A file locked elsewhere may have been fetched here while it was plain,
  // and the service worker keeps what it fetched.
  let filesLocked = false;

  // Every table written below has to be listed here. Touching one that is not
  // aborts the whole batch, and the same batch then fails on every retry, so
  // nothing from the server would ever arrive again.
  await database.transaction(
    "rw",
    [
      database.folders,
      database.notes,
      database.updates,
      database.snapshots,
      database.bodies,
      database.attachments,
      database.blobs,
      database.meta,
      database.outbox,
    ],
    async () => {
      for (const remote of batch.folders) {
        if (remote.purged) {
          await database.folders.delete(remote.folderId);
          continue;
        }
        const local = await database.folders.get(remote.folderId);
        await database.folders.put(local ? mergeFolder(local, remote) : toFolder(remote));
      }

      // Notes deleted for good in this batch: what is still to be sent of
      // them goes, once they all are (below).
      const purgedNotes = new Set<string>();
      for (const remote of batch.notes) {
        if (remote.purged) {
          if (await stashUnsent(remote.noteId, remote.purgedFor)) rescued.push(remote.noteId);
          await rememberPurgedTab(remote.noteId);
          await markDeletedLocked([await database.notes.get(remote.noteId)]);
          marks = undefined;
          await database.notes.delete(remote.noteId);
          await database.updates.where("noteId").equals(remote.noteId).delete();
          purgedNotes.add(remote.noteId);
          await database.snapshots.delete(remote.noteId);
          await database.bodies.delete(remote.noteId);
          // A lock this device set out to make goes with it: a note made
          // again under its id is not the one it meant to lock.
          await dropIntents([remote.noteId]);
          await letGoHeld([remote.noteId]);
          continue;
        }
        if (hold.has(remote.noteId)) {
          // Nothing of it taken: not the unlock, nor what came with it.
          await holdUnlock(remote, hold.get(remote.noteId));
          continue;
        }
        const local = await database.notes.get(remote.noteId);
        // Locked here since the unlocks were looked at: held, as one unproven.
        if (heldInBatch(remote, local, taken, proven)) {
          await holdUnlock(remote);
          continue;
        }
        if (!local && !remote.locked && !taken.has(remote.noteId)) {
          // Under the id of a locked note deleted here, a purge of it in
          // this very batch included: not the note, and not made one.
          marks ??= await lockMarks();
          if (marks[remote.noteId] !== undefined) {
            await holdUnlock(remote);
            continue;
          }
        }
        const merged = local ? mergeNote(local, remote) : toNote(remote);
        if (local?.locked && local.wrappedKey && merged.keyEpoch > local.keyEpoch) {
          await keepLeftKey(local);
        }
        await database.notes.put(merged);
        if (local?.locked && !merged.locked && unsealed.size > 0) {
          // Kept as typed, under the epoch they were typed in, to go again
          // under the new one (sync/engine rebaseNote), as unlocking here keeps them.
          for (const update of await database.updates
            .where("noteId")
            .equals(remote.noteId)
            .toArray()) {
            const plain = unsealed.get(String(update.localId));
            if (plain && update.iv && update.pushed === 0) {
              await database.updates.put({ ...update, data: plain, iv: undefined });
            }
          }
        }
        // An unlock held from before, which the note has moved past (locked
        // again elsewhere, or this one taken).
        await letGoHeld([remote.noteId], merged.keyEpoch);
        if (local && !local.locked && merged.locked) {
          await markHeldBeforeLock(remote.noteId, merged.keyEpoch);
        }
        if (!local || local.title !== merged.title || local.folderId !== merged.folderId) {
          renamed.push(remote.noteId);
        }

        const body = await database.bodies.get(remote.noteId);
        if (!body || body.keyEpoch !== remote.keyEpoch) {
          // A lock or unlock replaced the body wholesale.
          if (body) reload.add(remote.noteId);
          if (remote.lastUpdateSeq > 0 || remote.snapshotSeq > 0) {
            needBodies.add(remote.noteId);
          }
        } else if (body.throughSeq < remote.snapshotSeq) {
          needBodies.add(remote.noteId);
        }
      }

      // Notes whose unlock is held: their body as the unlock left it is not fetched.
      const held = new Set(Object.keys(await heldUnlocks()));
      // What is still to be sent of a note deleted for good, refused if
      // sent (set aside by an older version of the app, which the server
      // held back from learning of it, convex/sync heldForOlder): it goes
      // with the note. Looked through once for the batch.
      if (purgedNotes.size > 0) {
        await database.outbox.filter((entry) => purgedNotes.has(entry.entityId)).delete();
        // Nor any key kept of epochs they left (see keepLeftKey).
        const left = await getMeta<LeftKeys>(META.leftKeys, {});
        if (Object.keys(left).some((id) => purgedNotes.has(id))) {
          await setMeta(
            META.leftKeys,
            Object.fromEntries(Object.entries(left).filter(([id]) => !purgedNotes.has(id))),
          );
        }
      }

      for (const remote of batch.updates) {
        const own = await database.updates.where("opId").equals(remote.opId).first();
        if (own) {
          // Our own write coming back; record that the server has it.
          if (own.seq !== remote.seq || own.pushed !== 1) {
            await database.updates.update(own.localId!, { seq: remote.seq, pushed: 1 });
            echoed.add(remote.noteId);
          }
        } else if (remote.payload === undefined) {
          // This device's own, by the server's record, yet not here (the
          // local data was wiped since): its bytes come back with the body.
          if (!held.has(remote.noteId)) needBodies.add(remote.noteId);
        } else {
          const data = new Uint8Array(remote.payload);
          const iv = remote.iv ? new Uint8Array(remote.iv) : undefined;
          await database.updates.add({
            noteId: remote.noteId,
            seq: remote.seq,
            opId: remote.opId,
            keyEpoch: remote.keyEpoch,
            data,
            iv,
            pushed: 1,
            createdAt: Date.now(),
          });
          incoming.push({ noteId: remote.noteId, keyEpoch: remote.keyEpoch, data, iv });
          // Changed when it reached the server (older servers do not say:
          // now, then), not when this device took it in: every note would
          // otherwise come up "たった今" on a device signing in.
          const row = await database.notes.get(remote.noteId);
          if (row) {
            await database.notes.update(remote.noteId, {
              updatedAt: Math.max(row.updatedAt, remote.at ?? Date.now()),
            });
          }
        }

        // How far the local document reaches has to advance for this device's
        // own writes too. Locking and compaction both refuse to act unless the
        // local copy is known to cover every update on the server, and leaving
        // the marker behind on an echo makes that condition unreachable.
        // Only over a body this device has, under the same key: an update of a
        // note locked (or unlocked) since, with the body that came with that
        // still to fetch, does not make it whole. Counted as whole, the body
        // was never fetched, and the old key's parts stayed, which the new
        // key cannot open: such a note would not open here.
        const body = await database.bodies.get(remote.noteId);
        const row = await database.notes.get(remote.noteId);
        // This device's own update is under the key it was sealed with here,
        // whatever the echo says.
        const epoch = own ? own.keyEpoch : remote.keyEpoch;
        // With no body here yet, every update of a note never folded into a
        // snapshot is all of it; one that has a snapshot is not whole without it.
        const whole = body
          ? body.keyEpoch === epoch
          : row?.snapshotSeq === 0 && row.keyEpoch === epoch;
        // A locked note's body is never taken to be under an older key than
        // the note's: hydrate would read it as awaiting the sealed body.
        const older = !body && row?.locked === true && epoch < row.keyEpoch;
        if ((own || whole) && !older) {
          await database.bodies.put({
            noteId: remote.noteId,
            throughSeq: Math.max(body?.throughSeq ?? 0, remote.seq),
            // How far the body reaches moves; the key it is under does not.
            keyEpoch: body ? body.keyEpoch : epoch,
            text: body?.text ?? null,
            links: body?.links,
            updatedAt: Date.now(),
          });
        } else if (!held.has(remote.noteId)) {
          needBodies.add(remote.noteId);
        }
        // `lastUpdateSeq` is only carried on the note row, which is not resent
        // for content changes; keep it in step from the update itself.
        const note = await database.notes.get(remote.noteId);
        if (note && note.lastUpdateSeq < remote.seq) {
          await database.notes.update(remote.noteId, { lastUpdateSeq: remote.seq });
        }
      }

      for (const header of batch.snapshots) {
        if (held.has(header.noteId)) continue;
        const body = await database.bodies.get(header.noteId);
        if (
          !body ||
          body.keyEpoch !== header.keyEpoch ||
          body.throughSeq < header.coversThroughSeq
        ) {
          needBodies.add(header.noteId);
        }
      }

      // Locked notes' files deleted here, with their notes: read when first needed.
      let fileNotes: Record<string, string> | undefined;
      let fileNotesChanged = false;
      for (const remote of batch.attachments) {
        const before = await database.attachments.get(remote.attachmentId);
        if (remote.deletedAt !== null) {
          // A locked file's note kept past its row (see below), and so a
          // locked note's file said plain first: deleted, then made again
          // as another note's, it would be taken as that note's.
          if (
            before &&
            (before.locked || (await database.notes.get(before.noteId))?.locked === true)
          ) {
            fileNotes ??= await getMeta<Record<string, string>>(META.fileNotes, {});
            fileNotes[remote.attachmentId] = before.noteId;
            fileNotesChanged = true;
          }
          await database.attachments.delete(remote.attachmentId);
          await database.blobs.delete(remote.attachmentId);
          continue;
        }
        // A file is the note's it was made for, for good: the server never
        // gives one to another (attachments.reserve). A row under its id
        // naming another note is not the file's, and is not taken: a locked
        // note's image, said to be a plain note's, would be shown from the
        // server, and copied into the locked note as its own (media/
        // relock-copies). The note as this device has it, or, the file
        // deleted here while locked, as it had it then.
        let owner = before?.noteId;
        if (owner === undefined) {
          fileNotes ??= await getMeta<Record<string, string>>(META.fileNotes, {});
          owner = fileNotes[remote.attachmentId];
        }
        if (owner !== undefined && owner !== remote.noteId) continue;
        if (remote.locked && before && !before.locked) filesLocked = true;
        await database.attachments.put({ ...remote });
      }
      if (fileNotesChanged) await setMeta(META.fileNotes, fileNotes);

      await setMeta(META.cursor, batch.cursor);
      await setMeta(META.lastSyncAt, Date.now());
    },
  );

  // Not inside the transaction: it would end it.
  if (filesLocked) await purgeMediaCache();

  return {
    needBodies: [...needBodies],
    reload: [...reload],
    incoming,
    renamed,
    rescued,
    echoed: [...echoed],
  };
}

/**
 * A locked note's key epoch left here: its wrapped key kept, where this
 * device holds edits sealed under it it has not sent, so that they are
 * opened and sent again under the new one (sync/engine rebaseNote), not
 * dropped as unreadable. Inside the batch's transaction.
 */
async function keepLeftKey(local: Note): Promise<void> {
  const database = db();
  const unsent = await database.updates
    .where("noteId")
    .equals(local.noteId)
    .filter((update) => update.pushed === 0 && !!update.iv && update.keyEpoch === local.keyEpoch)
    .count();
  if (unsent === 0) return;
  const kept = await getMeta<LeftKeys>(META.leftKeys, {});
  await setMeta(META.leftKeys, {
    ...kept,
    [local.noteId]: { ...kept[local.noteId], [local.keyEpoch]: local.wrappedKey! },
  });
}

/** See META.leftKeys. */
export type LeftKeys = Record<string, Record<number, NonNullable<Note["wrappedKey"]>>>;
