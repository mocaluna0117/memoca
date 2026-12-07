import { uuidv7 } from "uuidv7";
import { getMeta, setMeta } from "./index";

export const META = {
  deviceId: "deviceId",
  cursor: "syncCursor",
  userKey: "userKey",
  clockOffset: "clockOffset",
  lastSyncAt: "lastSyncAt",
  /**
   * Pulled everything again once since pinned notes got places of their own:
   * a version from before kept no place for one changed meanwhile, which a
   * pull from where it left off would not bring again.
   */
  pinPlacesPulled: "pinPlacesPulled",
  /**
   * Asked the server, after pulling everything, which folders and notes kept
   * here it no longer has (SyncEngine.dropGhosts). Cleared to ask again.
   */
  ghostsChecked: "ghostsChecked",
  lastHlc: "lastHlc",
  /** Last known account snapshot, so the app renders before Convex answers. */
  profile: "profile",
  /** The vault record (wrapped keys only), so the vault opens offline. */
  vaultRecord: "vaultRecord",
  /** Passkeys registered or used on this device, offered first on unlock. */
  passkeyLocal: "passkeyLocal",
  /** When "use Face ID / Touch ID here too?" was last declined on this device. */
  passkeyOfferAt: "passkeyOfferAt",
  /** When this device last asked for a new recovery key, to ask at most daily. */
  recoveryNudgeAt: "recoveryNudgeAt",
  /** What the last check found that this vault's key cannot open. */
  vaultHealth: "vaultHealth",
  /** The desktop app's copy of the vault key, under the computer's own check (vault/device-unlock.ts). */
  deviceUnlock: "deviceUnlock",
  /** When the desktop app's offer of that was last declined here. */
  deviceUnlockOfferAt: "deviceUnlockOfferAt",
  /**
   * Files kept encrypted that a note not locked may be given a plaintext copy
   * of, as someone here said so (vault/plain-consent.ts): never synced.
   */
  plainConsent: "plainConsent",
  /** Which vault key this device has opened, for the account (vault/key-id.ts). */
  vaultKeyId: "vaultKeyId",
  /** The note the last copy, cut or drag here was made in, and when (vault/plain-consent.ts). */
  plainCarried: "plainCarried",
  /** Locked notes this device has sealed again for the server, by key epoch (reconcile.ts). */
  resealed: "resealed",
  /** A folder unlock this device has not finished, to resume on next open. */
  unlockJob: "unlockJob",
  /** Notes this device set out to lock, with the epoch each had then (vault/cascade). */
  lockIntents: "lockIntents",
  /** For each of those, the folder whose lock it was to be locked for (vault/lock-intents). */
  lockIntentFolders: "lockIntentFolders",
  /**
   * Locked notes the person moved here from under one folder's lock, to be
   * written in their sealed record as under another's, or none (vault/record-writes).
   */
  lockMoves: "lockMoves",
  /**
   * What each locked note's sealed record says of its files, as read here at
   * its epoch and how far it reached: read again once either moves (vault/record-writes).
   */
  sealedIndex: "sealedIndex",
  /** Unlocks of notes held locked here, not taken: no proof of the person's yet (vault/unlock-proof). */
  heldUnlocks: "heldUnlocks",
  /** Notes deleted here while locked, with their epoch: one under such an id is not taken as plaintext (vault/unlock-proof). */
  lockMarks: "lockMarks",
  /**
   * Locked files the server said were deleted, each with the note it was
   * made for: a row under such an id naming another note is not the file's
   * (sync/apply).
   */
  fileNotes: "fileNotes",
  /** Copies of other notes' files the server refused, and what they copied. */
  refusedCopies: "refusedCopies",
  /**
   * What was being written in a tab of the quick note, until it is saved:
   * under `quickDraft:<tab>`. Under this key itself, the one draft of a
   * version with no tabs, taken into the first tab (lib/quick/draft.ts).
   */
  quickDraft: "quickDraft",
  /** The folder the quick note saves into, as last chosen on this device: under `quickFolder:<account>`. */
  quickFolder: "quickFolder",
  /** The quick note's tabs, in order, and the one shown: under `quickTabs:<account>`. */
  quickTabs: "quickTabs",
  /** Whether each of the quick note's tabs holds what is not saved, as last seen here: under `quickUnsaved:<account>`. */
  quickUnsaved: "quickUnsaved",
  /** Each quick note's tab as last written in here, and the note it was saved to then (lib/quick/written-here.ts): never synced. */
  quickWrittenHere: "quickWrittenHere",
  /**
   * Quick note tabs this device put into another and asked the server to
   * delete for good, until that comes back (lib/quick/merge): by tab.
   */
  quickMergePurge: "quickMergePurge",
  /**
   * What this device wrote in a quick note tab and had not sent, as the tab
   * was deleted for good elsewhere, put into another: under
   * `quickRescue:<tab>`, until it is made a tab of its own (lib/quick/rescue).
   */
  quickRescue: "quickRescue",
  /**
   * An image being made ready for a quick note tab in some window of this
   * device: under `quickRescueHold:<tab>:<id>`, while it is, so that a tab
   * deleted so meanwhile waits for it to be put in (lib/quick/rescue-stash).
   */
  quickRescueHold: "quickRescueHold",
  /**
   * Quick note tabs deleted for good, as that was taken in here, and when:
   * one made a moment ago, with no note yet, is not shown as one still to
   * be made (lib/quick/draft goneTabs). Only for as long as a tab may be so.
   */
  quickTabsPurged: "quickTabsPurged",
  /**
   * Wrapped keys of epochs locked notes have left here (locked again
   * elsewhere) while this device held edits sealed under them it had not
   * sent: by note, then epoch, until those are sent again under the note's
   * new key (sync/engine rebaseNote). Wrapped by the vault, as a note's is.
   */
  leftKeys: "leftKeys",
  /** Images written again as WebP whose replacement the server has yet to hear of. */
  replacedToTell: "replacedToTell",
  /** Images that, written again as WebP, came to no less (or are animated): not offered again. */
  convertKept: "convertKept",
  /**
   * Notes made here for Inbox before this device had it (a new account's
   * first, say): kept at the top level meanwhile, filed once it arrives.
   */
  awaitingInbox: "awaitingInbox",
} as const;

/**
 * A stable id for this browser profile. It breaks ties in last-writer-wins and
 * lets the server tell this device's own echoes from a peer's changes.
 */
export async function deviceId(): Promise<string> {
  const existing = await getMeta<string | null>(META.deviceId, null);
  if (existing) return existing;
  const fresh = uuidv7();
  await setMeta(META.deviceId, fresh);
  return fresh;
}
