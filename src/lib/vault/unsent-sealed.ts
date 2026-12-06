"use client";

import { ctx } from "@/lib/crypto/context";
import { open } from "@/lib/crypto/primitives";
import { vault } from "@/lib/crypto/vault";
import { db } from "@/lib/db";
import type { PullBatch } from "@/lib/sync/apply";

type RemoteNote = PullBatch["notes"][number];

/**
 * What this device typed into a note locked here and has not sent, sealed
 * under the note's key, as an unlock done elsewhere arrives: once it is
 * taken, the note's key for that epoch is gone (sync/apply mergeNote), and
 * nothing could read them, so they would go (sync/engine rebaseNote).
 * Opened first, while the key is in hand, as unlocking here does
 * (vault/actions unlockNote): by localId, what each holds. Each then goes
 * as it was typed, under the note's new epoch.
 *
 * Only with the vault open, and only for unlocks taken now: one held (see
 * vault/unlock-proof unlocksToHold) is taken later, with the vault open,
 * through here again. Checked before the batch's transaction, which opening
 * them with the vault would end.
 */
export async function openUnsentSealed(
  rows: readonly RemoteNote[],
  held: ReadonlyMap<string, unknown>,
): Promise<Map<string, Uint8Array>> {
  const opened = new Map<string, Uint8Array>();
  if (!vault.isUnlocked) return opened;
  const database = db();
  for (const row of rows) {
    if (row.purged || row.locked || held.has(row.noteId)) continue;
    const local = await database.notes.get(row.noteId);
    if (!local?.locked || !local.wrappedKey || row.keyEpoch <= local.keyEpoch) continue;
    const unsent = await database.updates
      .where("noteId")
      .equals(row.noteId)
      .filter((update) => update.pushed === 0 && !!update.iv && update.keyEpoch === local.keyEpoch)
      .toArray();
    if (unsent.length === 0) continue;
    let key: CryptoKey;
    try {
      key = await vault.noteKey(row.noteId, local.keyEpoch, local.wrappedKey);
    } catch {
      continue;
    }
    for (const update of unsent) {
      try {
        opened.set(
          String(update.localId),
          await open(
            key,
            new Uint8Array(update.data),
            new Uint8Array(update.iv!),
            ctx.yjsUpdate(row.noteId, update.keyEpoch),
          ),
        );
      } catch {
        // Not opened: goes, as it did before.
      }
    }
  }
  return opened;
}
