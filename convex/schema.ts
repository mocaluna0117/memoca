import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { inquiryFromValidator } from "./lib/inquiry";
import { styleValidator } from "./lib/style";

/**
 * A hybrid logical clock stamp. `t` is wall-clock milliseconds nudged forward so
 * it never goes backwards on a device; `d` is the device id and breaks ties so
 * two devices can never both "win" a field.
 */
export const stamp = v.object({ t: v.number(), d: v.string() });

/** Ciphertext blob plus its AES-GCM initialisation vector. */
export const sealed = v.object({ ct: v.bytes(), iv: v.bytes() });

const folderStamps = v.object({
  name: stamp,
  place: stamp,
  trash: stamp,
  lock: stamp,
  /** Whether it is pinned. Optional because folders written before they could be have none. */
  pin: v.optional(stamp),
});

const noteStamps = v.object({
  title: stamp,
  /**
   * The list preview is derived from the body, so it changes on every edit
   * while the title changes only when someone renames the note. Sharing one
   * stamp meant a body edit had to resend the title it had read moments
   * earlier, and a rename landing in between was overwritten with the stale
   * value. Optional because rows written before this existed have no stamp.
   */
  preview: v.optional(stamp),
  place: stamp,
  pin: stamp,
  /**
   * Where a pinned note is among the pinned (pinKey), on a stamp of its own:
   * placing one again is never a decision to pin it. Optional because rows
   * written before this existed have none.
   */
  pinPlace: v.optional(stamp),
  trash: stamp,
  lock: stamp,
});

export default defineSchema({
  /** One row per person. `authId` is the Better Auth user id. */
  users: defineTable({
    authId: v.string(),
    email: v.string(),
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    role: v.union(v.literal("user"), v.literal("admin")),
    quotaBytes: v.number(),
    usedBytes: v.number(),
    reservedBytes: v.number(),
    /**
     * What the account's notes' versions (noteVersions) take, all together:
     * not counted in usedBytes, but held to the same quota (versions.save).
     * Unset on accounts from before it was kept: taken as none.
     */
    versionBytes: v.optional(v.number()),
    settings: v.object({
      theme: v.union(v.literal("system"), v.literal("light"), v.literal("dark")),
      /** The app's look (src/lib/style.ts), on every device of the account: unset, the first (stylish). */
      style: v.optional(styleValidator),
      trashRetentionDays: v.number(),
      autoLockMinutes: v.number(),
      prefetchBodies: v.boolean(),
    }),
    createdAt: v.number(),
    /** When the account first saw the app's welcome (lib/welcome): shown until it has, once. */
    welcomedAt: v.optional(v.number()),
  })
    .index("by_authId", ["authId"])
    .index("by_email", ["email"]),

  /**
   * The per-user sync clock. Every mutation that writes syncable rows reads this
   * document, stamps each written row with an incremented `seq`, and writes it
   * back. Convex serialises conflicting transactions on this single document, so
   * seq order is guaranteed to equal commit order — which is what makes a simple
   * "give me everything after N" cursor correct.
   */
  syncHeads: defineTable({
    userId: v.id("users"),
    seq: v.number(),
    /** deviceId -> last push time. Used to detect that another device is active. */
    lastPushByDevice: v.record(v.string(), v.number()),
  }).index("by_user", ["userId"]),

  /** Single-row service configuration, editable from the admin screen. */
  appConfig: defineTable({
    key: v.literal("global"),
    signupOpen: v.boolean(),
    maxUsers: v.number(),
    userCount: v.number(),
    defaultQuotaBytes: v.number(),
    maxImageBytes: v.number(),
    maxVideoBytes: v.number(),
  }).index("by_key", ["key"]),

  inviteCodes: defineTable({
    code: v.string(),
    createdBy: v.union(v.id("users"), v.null()),
    usesLeft: v.number(),
    expiresAt: v.union(v.number(), v.null()),
    memo: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_code", ["code"]),

  folders: defineTable({
    userId: v.id("users"),
    /** Client-generated UUIDv7. Stable across devices; `_id` is never synced. */
    folderId: v.string(),
    parentId: v.union(v.string(), v.null()),
    /** Plaintext name, or null when the folder is locked. */
    name: v.union(v.string(), v.null()),
    /** Encrypted name, present only when locked. */
    nameSealed: v.optional(sealed),
    icon: v.union(v.string(), v.null()),
    sortKey: v.string(),
    locked: v.boolean(),
    /**
     * Pinned: shown above its siblings in the sidebar. Missing on folders
     * from before they could be (not pinned).
     */
    pinned: v.optional(v.boolean()),
    /**
     * "inbox" marks the undeletable quick-capture folder, "templates" the
     * one whose notes are the templates new notes are made from. Neither is
     * trashed or locked.
     */
    // "journal": the days' notes' folder of 今日のメモ, since taken out of
    // the app; kept for the rows made then, read as none (lib/folders).
    system: v.union(v.literal("inbox"), v.literal("templates"), v.literal("journal"), v.null()),
    deletedAt: v.union(v.number(), v.null()),
    purged: v.boolean(),
    /**
     * When it was purged, from which its tombstone is kept. Missing on
     * tombstones from before this was recorded, until the weekly pass that
     * drops old ones first sees them.
     */
    purgedAt: v.optional(v.number()),
    ts: folderStamps,
    deviceId: v.string(),
    seq: v.number(),
  })
    .index("by_user_seq", ["userId", "seq"])
    .index("by_user_folder", ["userId", "folderId"])
    .index("by_user_parent", ["userId", "parentId"])
    // The live ones under a folder, past those purged (kept as tombstones).
    .index("by_user_parent_purged", ["userId", "parentId", "purged"])
    .index("by_user_system", ["userId", "system"])
    .index("by_purge", ["purged", "deletedAt"])
    .index("by_purged_at", ["purged", "purgedAt"]),

  notes: defineTable({
    userId: v.id("users"),
    noteId: v.string(),
    folderId: v.union(v.string(), v.null()),
    kind: v.union(v.literal("note"), v.literal("quick")),
    /** Plaintext title, or null when locked. */
    title: v.union(v.string(), v.null()),
    titleSealed: v.optional(sealed),
    /** Short plaintext excerpt for list rows; null when locked. */
    preview: v.union(v.string(), v.null()),
    pinned: v.boolean(),
    /**
     * Where a pinned note is among the pinned ones, in every list, as placed
     * by hand (a sort key, as sortKey is among a folder's notes). Absent on
     * notes pinned before this was recorded. Kept, unused, once unpinned.
     */
    pinKey: v.optional(v.string()),
    sortKey: v.string(),
    locked: v.boolean(),
    /** Bumped on every lock/unlock so stale writes from other devices are rejected. */
    keyEpoch: v.number(),
    /** Per-note data key wrapped by the vault key. Present only when locked. */
    wrappedKey: v.optional(sealed),
    /**
     * Why it is locked: by hand ("note"), or because it is in a locked folder
     * ("folder"). Taking a folder's lock off leaves the first kind locked.
     * Missing on notes locked before this was recorded.
     */
    lockOrigin: v.optional(v.union(v.literal("note"), v.literal("folder"))),
    /**
     * Sealed by the vault of the device that took the lock off, for this note
     * and the epoch it was unlocked at: what tells another device the unlock
     * was the person's (src/lib/vault/unlock-proof). Only while unlocked.
     */
    unlockProof: v.optional(sealed),
    deletedAt: v.union(v.number(), v.null()),
    purged: v.boolean(),
    /** When it was purged; as on folders. */
    purgedAt: v.optional(v.number()),
    /**
     * Why it was purged, when it matters to a device that still holds edits
     * of it not sent: "merge", a quick note tab whose words went into
     * another (src/lib/quick/merge), what such a device wrote is kept there
     * as a tab of its own (src/lib/quick/rescue).
     */
    purgedFor: v.optional(v.literal("merge")),
    /** seq of the newest row in noteUpdates for this note (0 when none). */
    lastUpdateSeq: v.number(),
    /** `coversThroughSeq` of the current snapshot (0 when none). */
    snapshotSeq: v.number(),
    /**
     * The `lastUpdateSeq` that the latest report of the files this note uses
     * was based on (attachments.reportRefs). Absent until a device has
     * reported it once. Unused files are only deleted while every note of the
     * user has a current report.
     */
    refsThroughSeq: v.optional(v.number()),
    /** How much has accumulated since the snapshot; drives compaction. */
    sinceSnapshot: v.object({ count: v.number(), bytes: v.number() }),
    /** Snapshot + pending updates, counted against the storage quota. */
    bodyBytes: v.number(),
    ts: noteStamps,
    deviceId: v.string(),
    seq: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_seq", ["userId", "seq"])
    .index("by_user_note", ["userId", "noteId"])
    .index("by_user_folder", ["userId", "folderId"])
    // The live ones in a folder, past those purged (kept as tombstones for
    // 90 days): read by the first rows alone, a folder with many of them
    // had its live notes past the first 500 never reached.
    .index("by_user_folder_purged", ["userId", "folderId", "purged"])
    .index("by_user_updated", ["userId", "updatedAt"])
    .index("by_purge", ["purged", "deletedAt"])
    .index("by_purged_at", ["purged", "purgedAt"]),

  /** Yjs document updates. Append-only until compaction folds them into a snapshot. */
  noteUpdates: defineTable({
    userId: v.id("users"),
    noteId: v.string(),
    /** Client-generated; de-duplicates replayed pushes. */
    opId: v.string(),
    deviceId: v.string(),
    keyEpoch: v.number(),
    payload: v.bytes(),
    /** Present when the note is locked (payload is then ciphertext). */
    iv: v.optional(v.bytes()),
    size: v.number(),
    seq: v.number(),
  })
    .index("by_user_seq", ["userId", "seq"])
    .index("by_note_seq", ["userId", "noteId", "seq"])
    .index("by_user_op", ["userId", "opId"]),

  /**
   * The files an account said it was about to upload, by their SHA-256 (hex),
   * as it was given an address to upload to (attachments.reserve,
   * notes.snapshotUploadUrl). Storage does not say who uploaded a file: a
   * file is taken for an account only if that account said it would upload
   * one with that very hash (lib/files.ts uploadedSize). Gone a day on.
   */
  uploadClaims: defineTable({
    userId: v.id("users"),
    sha256: v.string(),
    expiresAt: v.number(),
  })
    .index("by_user_sha", ["userId", "sha256"])
    .index("by_expires", ["expiresAt"]),

  /** Exactly one row per note: the merged Yjs state up to `coversThroughSeq`. */
  /**
   * Earlier versions of a note, kept for a while so it can be put back as it
   * was (convex/versions.ts): its whole state, saved by a device at most
   * every ten minutes while it is edited, encrypted as its updates are when
   * the note is locked. Fewer kept the older they are, none past 30 days,
   * all gone when the note is purged, locked or unlocked.
   */
  noteVersions: defineTable({
    userId: v.id("users"),
    noteId: v.string(),
    keyEpoch: v.number(),
    /**
     * Always in file storage, never inline: thinning reads every version of
     * a note, which with its state inline could be more than a mutation may.
     */
    storageId: v.id("_storage"),
    iv: v.optional(v.bytes()),
    size: v.number(),
    createdAt: v.number(),
  })
    .index("by_user_note_created", ["userId", "noteId", "createdAt"])
    .index("by_created", ["createdAt"])
    .index("by_storage", ["storageId"]),

  noteSnapshots: defineTable({
    userId: v.id("users"),
    noteId: v.string(),
    keyEpoch: v.number(),
    coversThroughSeq: v.number(),
    /**
     * Inline for small documents: in headers written before they were kept
     * apart (noteSnapshotPayloads) only.
     */
    payload: v.optional(v.bytes()),
    /** Used instead of `payload` when the snapshot approaches the 1 MiB doc limit. */
    storageId: v.optional(v.id("_storage")),
    iv: v.optional(v.bytes()),
    size: v.number(),
    seq: v.number(),
    createdAt: v.number(),
  })
    .index("by_user_seq", ["userId", "seq"])
    .index("by_user_note", ["userId", "noteId"])
    .index("by_storage", ["storageId"]),

  /**
   * A snapshot's bytes kept inline, apart from its header (lib/snapshots):
   * read only to be sent, not by every pull that sends the header.
   */
  noteSnapshotPayloads: defineTable({
    userId: v.id("users"),
    snapshotId: v.id("noteSnapshots"),
    payload: v.bytes(),
  })
    .index("by_snapshot", ["snapshotId"])
    .index("by_user", ["userId"]),

  attachments: defineTable({
    userId: v.id("users"),
    attachmentId: v.string(),
    noteId: v.string(),
    /** reserved -> committed, or -> orphan when the upload never completed. */
    status: v.union(v.literal("reserved"), v.literal("committed"), v.literal("orphan")),
    storageId: v.union(v.id("_storage"), v.null()),
    /** Quota held while the upload is in flight. */
    reservedBytes: v.number(),
    /** Real size, read back from Convex storage at commit time. */
    bytes: v.number(),
    mime: v.union(v.string(), v.null()),
    name: v.union(v.string(), v.null()),
    /** Encrypted {name, mime} for locked attachments. */
    metaSealed: v.optional(sealed),
    locked: v.boolean(),
    wrappedKey: v.optional(sealed),
    /** IV of the encrypted file body. */
    contentIv: v.optional(v.bytes()),
    width: v.union(v.number(), v.null()),
    height: v.union(v.number(), v.null()),
    /**
     * Set when no block references it any more; deleted 30 days later, or a
     * day later for a file replaced by a smaller copy of itself.
     */
    unreferencedAt: v.union(v.number(), v.null()),
    /** When a smaller copy took its place (a PNG written again as WebP, say). */
    replacedAt: v.optional(v.number()),
    deletedAt: v.union(v.number(), v.null()),
    /** Reservation deadline; the hourly reaper releases anything past it. */
    expiresAt: v.union(v.number(), v.null()),
    /**
     * What kind of file it is, as the device declared it: known even for a
     * locked file, whose type is encrypted. Missing on files from before.
     */
    category: v.optional(v.union(v.literal("image"), v.literal("video"), v.literal("other"))),
    seq: v.number(),
    createdAt: v.number(),
  })
    .index("by_user_seq", ["userId", "seq"])
    .index("by_user_attachment", ["userId", "attachmentId"])
    .index("by_user_note", ["userId", "noteId"])
    .index("by_status_expires", ["status", "expiresAt"])
    .index("by_storage", ["storageId"])
    .index("by_unreferenced", ["unreferencedAt"])
    .index("by_deleted_at", ["deletedAt"]),

  /**
   * Which note uses which file, as its devices last reported it. One row per
   * pair. A file can be used by more than the note it was uploaded to, when it
   * is copied into another, so a file is unused only when no row names it.
   */
  attachmentRefs: defineTable({
    userId: v.id("users"),
    noteId: v.string(),
    attachmentId: v.string(),
  })
    .index("by_user_note", ["userId", "noteId"])
    .index("by_user_attachment", ["userId", "attachmentId"]),

  /**
   * The vault key, wrapped once per unlock method. The key itself never leaves
   * the browser, so the server holds only ciphertext it cannot open.
   */
  vaults: defineTable({
    userId: v.id("users"),
    argon: v.object({ m: v.number(), t: v.number(), p: v.number() }),
    saltPw: v.bytes(),
    pwWrap: sealed,
    recWrap: v.union(
      v.object({ hkdfSalt: v.bytes(), ct: v.bytes(), iv: v.bytes() }),
      v.null(),
    ),
    prfWraps: v.array(
      v.object({
        credentialId: v.string(),
        prfInput: v.bytes(),
        hkdfSalt: v.bytes(),
        ct: v.bytes(),
        iv: v.bytes(),
        label: v.string(),
        createdAt: v.number(),
      }),
    ),
    version: v.number(),
    updatedAt: v.number(),
    /**
     * How the recovery key was shown when this wrapping was made: 2 means in
     * full. Missing means before that fix, when the display cut the key short
     * and it could never open the vault.
     */
    recoveryFormat: v.optional(v.number()),
    /** When the person last confirmed they kept the current recovery key. */
    recoveryCheckedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),

  /**
   * Where each device that asked for the Todo's reminders is sent them: its
   * browser's push subscription (Web Push), one row a device. Taken out as
   * the device signs out, or as its push service says it is gone.
   */
  pushSubscriptions: defineTable({
    userId: v.id("users"),
    endpoint: v.string(),
    p256dh: v.string(),
    auth: v.string(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_endpoint", ["endpoint"]),

  /**
   * The Todo's reminders still to come, as a device worked them out from the
   * Todo's dues and the times chosen (src/lib/notify/reminders.ts): each
   * sent, at its time, to every device of the account (reminders.fire), and
   * gone once it is. Replaced whole by the device that changes the Todo.
   */
  reminders: defineTable({
    userId: v.id("users"),
    /** The item's block id and which of the times it is: the same on every device. */
    key: v.string(),
    at: v.number(),
    title: v.string(),
    body: v.string(),
    scheduledId: v.optional(v.id("_scheduled_functions")),
  }).index("by_user_key", ["userId", "key"]),

  /**
   * What people sent from お問い合わせ (inquiries.send), read by the admins
   * in the admin screen; each admin's devices that take the Todo's
   * reminders are told as one arrives. From someone signed in, their
   * account and its address; from the front page, signed out, the address
   * they gave to be answered at.
   */
  inquiries: defineTable({
    userId: v.union(v.id("users"), v.null()),
    /** Where to answer: the account's address, or the one given. */
    email: v.string(),
    body: v.string(),
    from: inquiryFromValidator,
    /** The browser or app it came from, and the site's build: what an answer may need. */
    userAgent: v.string(),
    build: v.string(),
    createdAt: v.number(),
    /** When an admin marked it read; null until one has. */
    readAt: v.union(v.number(), v.null()),
  }).index("by_readAt", ["readAt"]),
});
