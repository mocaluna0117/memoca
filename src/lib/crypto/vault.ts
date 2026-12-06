"use client";

import { toArrayBuffer, toBytes } from "@/lib/bytes";
import type { Sealed } from "@/lib/types";
import { ctx, HKDF_INFO } from "./context";
import {
  type ArgonParams,
  DEFAULT_ARGON,
  KEY_BYTES,
  argonKey,
  hkdfKey,
  importAesKey,
  open,
  randomBytes,
  seal,
  wipe,
} from "./primitives";
import { formatRecoveryKey, parseRecoveryKey } from "./recovery-key";

export type VaultRecord = {
  argon: ArgonParams;
  saltPw: ArrayBuffer;
  pwWrap: Sealed;
  recWrap: { hkdfSalt: ArrayBuffer; ct: ArrayBuffer; iv: ArrayBuffer } | null;
  passkeys: {
    credentialId: string;
    prfInput: ArrayBuffer;
    hkdfSalt: ArrayBuffer;
    ct: ArrayBuffer;
    iv: ArrayBuffer;
    label: string;
    createdAt: number;
  }[];
  version: number;
};

/**
 * Holds the unwrapped vault key for as long as the app is unlocked.
 *
 * The key is a non-extractable CryptoKey, so even code running on the page
 * cannot read its bytes back out. It lives only in memory: an iOS process kill,
 * a tab close or the auto-lock timer all drop it, and the next unlock is one
 * Face ID prompt away.
 */
/**
 * Work that has to finish while the key is still available, such as writing
 * edits that are still buffered. `pending` says whether any is left, so a
 * close can keep saving until nothing is.
 */
export type BeforeCloseHook = {
  save: () => Promise<void> | void;
  pending?: () => boolean;
};

/** How long a close waits for buffered work before closing anyway. */
const CLOSE_GRACE_MS = 1500;

/** Why the vault closed: someone asked, or nobody did anything for a while. */
export type CloseReason = "manual" | "idle";

/** What an unlock proof holds: its context (ctx.unlockProof) says what it is of. */
const UNLOCK_PROOF = new TextEncoder().encode("unlocked");

class VaultSession {
  private key: CryptoKey | null = null;
  /** Note keys opened here, each with the wrapped key it was opened from. */
  private noteKeys = new Map<string, { wrapped: Uint8Array; key: CryptoKey }>();
  private listeners = new Set<(unlocked: boolean) => void>();
  private beforeClose = new Set<BeforeCloseHook>();
  private closing: Promise<void> | null = null;
  private lockTimer: ReturnType<typeof setTimeout> | null = null;
  private autoLockMs = 5 * 60_000;
  /** When the vault closes if nothing happens before then; 0 when closed. */
  private deadline = 0;
  /** Work that must not lose the key half way, such as locking a folder. */
  private holds = 0;
  private closeWhenReleased: CloseReason | null = null;
  private closedListeners = new Set<(reason: CloseReason) => void>();

  get isUnlocked(): boolean {
    return this.key !== null;
  }

  subscribe(listener: (unlocked: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    for (const listener of this.listeners) listener(this.isUnlocked);
  }

  setAutoLockMinutes(minutes: number) {
    this.autoLockMs = Math.max(1, minutes) * 60_000;
    if (this.key) this.restartCountdown();
  }

  get autoLockMinutes(): number {
    return this.autoLockMs / 60_000;
  }

  /** Called when the vault closes by `close`, with the reason. */
  onClosed(listener: (reason: CloseReason) => void): () => void {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  /**
   * Restarts the inactivity countdown; called on any use of the app.
   *
   * Before, nothing called it, so the vault closed a fixed time after it was
   * opened, often in the middle of typing. A deadline already past is not
   * extended: a phone that slept through it closes the vault on the first tap
   * back, rather than letting that tap keep it open.
   */
  touch() {
    if (!this.key) return;
    if (this.checkDeadline()) return;
    this.restartCountdown();
  }

  /**
   * Closes the vault if its time is up. Timers do not run while a phone
   * sleeps or the app is in the background, so this is asked again whenever
   * the app comes back. Returns whether it is closing.
   */
  checkDeadline(): boolean {
    if (!this.key || this.deadline === 0 || Date.now() < this.deadline) return false;
    void this.close("idle");
    return true;
  }

  /**
   * Keeps the vault open until the returned release is called, for work that
   * would otherwise stop half way, such as locking every note in a folder.
   * A close asked for in the meantime happens once the work is done.
   */
  hold(): () => void {
    this.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds > 0) return;
      const pending = this.closeWhenReleased;
      this.closeWhenReleased = null;
      if (pending) void this.close(pending);
      else this.checkDeadline();
    };
  }

  private restartCountdown() {
    this.deadline = Date.now() + this.autoLockMs;
    this.schedule(this.autoLockMs);
  }

  private schedule(ms: number) {
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => {
      this.lockTimer = null;
      if (!this.key) return;
      const remaining = this.deadline - Date.now();
      if (remaining > 0) this.schedule(remaining);
      else void this.close("idle");
    }, ms);
  }

  /** Registers work to finish before the vault closes. Returns an unregister. */
  onBeforeClose(hook: BeforeCloseHook): () => void {
    this.beforeClose.add(hook);
    return () => this.beforeClose.delete(hook);
  }

  /**
   * Closes the vault after saving what is still buffered.
   *
   * Dropping the key first lost the last half second of typing in a locked
   * note: those edits can only be written encrypted, and once the key was gone
   * they were thrown away with the editor. Saving repeats while anything is
   * still pending, because typing can continue during a save, then gives up
   * after a short grace period so a stuck save cannot keep the vault open.
   */
  close(reason: CloseReason = "manual"): Promise<"closed" | "deferred" | "none"> {
    if (!this.key) return Promise.resolve("none");
    if (this.holds > 0) {
      // An asked-for close wins over an idle one, for the message it gets.
      if (this.closeWhenReleased !== "manual") this.closeWhenReleased = reason;
      return Promise.resolve("deferred");
    }
    this.closing ??= (async () => {
      const deadline = Date.now() + CLOSE_GRACE_MS;
      try {
        do {
          const remaining = Math.max(0, deadline - Date.now());
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.allSettled([...this.beforeClose].map(async (hook) => hook.save())),
            new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
          clearTimeout(timer);
          // Give the event loop a turn before asking again. Pending work may be
          // waiting on I/O that only completes in a later task, and asking from
          // microtasks alone would spin without ever letting it finish.
          await new Promise((resolve) => setTimeout(resolve, 0));
        } while (
          [...this.beforeClose].some((hook) => hook.pending?.() ?? false) &&
          Date.now() < deadline
        );
      } finally {
        this.closing = null;
        this.lock();
        for (const listener of this.closedListeners) listener(reason);
      }
    })();
    return this.closing.then(() => "closed" as const);
  }

  adopt(key: CryptoKey) {
    this.key = key;
    this.noteKeys.clear();
    this.closeWhenReleased = null;
    this.restartCountdown();
    this.emit();
  }

  /**
   * Drops the key at once, without saving anything first. For signing out and
   * switching accounts; everything else goes through `close`.
   */
  lock() {
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = null;
    this.deadline = 0;
    this.key = null;
    this.noteKeys.clear();
    this.emit();
  }

  private require(): CryptoKey {
    if (!this.key) throw new VaultLockedError();
    return this.key;
  }

  /* ---------------------------------------------------------------- notes */

  /**
   * A fresh data key for a note that is about to be locked. Not kept for
   * {@link noteKey}, which reads the note's key from its wrapped key once
   * the lock is the note's.
   */
  async createNoteKey(noteId: string, epoch: number): Promise<{ key: CryptoKey; wrapped: Sealed }> {
    const raw = randomBytes(KEY_BYTES);
    const key = await importAesKey(raw);
    const wrapped = await seal(this.require(), raw, ctx.noteKeyWrap(noteId, epoch));
    wipe(raw);
    return {
      key,
      wrapped: { ct: toArrayBuffer(wrapped.ct), iv: toArrayBuffer(wrapped.iv) },
    };
  }

  /**
   * A note's key at an epoch, opened from its wrapped key. One opened before
   * is given again only for the same wrapped key: another one at that epoch
   * (a lock that did not go through, and one that did) is opened afresh.
   */
  async noteKey(noteId: string, epoch: number, wrapped: Sealed): Promise<CryptoKey> {
    const cacheKey = `${noteId}:${epoch}`;
    const ct = toBytes(wrapped.ct);
    const iv = toBytes(wrapped.iv);
    const which = new Uint8Array(iv.byteLength + ct.byteLength);
    which.set(iv);
    which.set(ct, iv.byteLength);
    const cached = this.noteKeys.get(cacheKey);
    if (cached && sameBytes(cached.wrapped, which)) return cached.key;
    const raw = await open(this.require(), ct, iv, ctx.noteKeyWrap(noteId, epoch));
    const key = await importAesKey(raw);
    wipe(raw);
    this.noteKeys.set(cacheKey, { wrapped: which, key });
    return key;
  }

  async createAttachmentKey(attachmentId: string): Promise<{ key: CryptoKey; wrapped: Sealed }> {
    const raw = randomBytes(KEY_BYTES);
    const key = await importAesKey(raw);
    const wrapped = await seal(this.require(), raw, ctx.attachmentKeyWrap(attachmentId));
    wipe(raw);
    return {
      key,
      wrapped: { ct: toArrayBuffer(wrapped.ct), iv: toArrayBuffer(wrapped.iv) },
    };
  }

  async attachmentKey(attachmentId: string, wrapped: Sealed): Promise<CryptoKey> {
    const raw = await open(
      this.require(),
      toBytes(wrapped.ct),
      toBytes(wrapped.iv),
      ctx.attachmentKeyWrap(attachmentId),
    );
    const key = await importAesKey(raw);
    wipe(raw);
    return key;
  }

  /* --------------------------------------------------------------- unlocks */

  /**
   * Seals that the person took a note's lock off, for the epoch it is
   * unlocked at: only a vault of theirs can, so their other devices take the
   * unlock as theirs only with it (vault/unlock-proof).
   */
  async sealUnlockProof(noteId: string, epoch: number): Promise<Sealed> {
    const sealed = await seal(this.require(), UNLOCK_PROOF, ctx.unlockProof(noteId, epoch));
    return { ct: toArrayBuffer(sealed.ct), iv: toArrayBuffer(sealed.iv) };
  }

  /** Whether `proof` is this vault's, for this note and epoch. */
  async checkUnlockProof(noteId: string, epoch: number, proof: Sealed): Promise<boolean> {
    try {
      const plain = await open(
        this.require(),
        toBytes(proof.ct),
        toBytes(proof.iv),
        ctx.unlockProof(noteId, epoch),
      );
      return (
        plain.length === UNLOCK_PROOF.length && plain.every((byte, i) => byte === UNLOCK_PROOF[i])
      );
    } catch (cause) {
      if (cause instanceof VaultLockedError) throw cause;
      return false;
    }
  }

  /* --------------------------------------------------------------- folders */

  /** Opens a folder name sealed by an earlier version, to restore it. */
  async openFolderName(folderId: string, sealed: Sealed): Promise<string> {
    const plain = await open(
      this.require(),
      toBytes(sealed.ct),
      toBytes(sealed.iv),
      ctx.folderName(folderId),
    );
    return new TextDecoder().decode(plain);
  }
}

export class VaultLockedError extends Error {
  constructor() {
    super("金庫が閉じています。");
    this.name = "VaultLockedError";
  }
}

export const vault = new VaultSession();

/* ------------------------------------------------------------------ setup */

export type PreparedVault = {
  record: {
    argon: ArgonParams;
    saltPw: ArrayBuffer;
    pwWrap: Sealed;
    recWrap: { hkdfSalt: ArrayBuffer; ct: ArrayBuffer; iv: ArrayBuffer };
  };
  /** Shown once, never stored. Losing every factor means losing the data. */
  recoveryKey: Uint8Array;
  /** What the key is known by on this device once it is the account's (vault/key-id.ts). */
  keyId: string;
  /**
   * Starts using the new key in this session. Call it only once the server
   * has stored `record`: a key the server never saw opens nothing after a
   * reload, and anything locked with it in the meantime is lost.
   */
  adopt(): void;
  /** Throws the key away, for when the server already holds a vault. */
  discard(): void;
  /**
   * A copy of the raw key, when asked for with `keepRaw`, for registering a
   * passkey straight after creation without asking for the password again.
   * Once only; the caller wipes it.
   */
  takeRaw(): Uint8Array | null;
};

/**
 * Makes a vault key and wraps it under both a password and a recovery key,
 * without using it yet.
 *
 * Two independent wrappings exist from the very first moment on purpose: a
 * single-factor vault is one forgotten password away from permanent data loss,
 * and no one can reset it for the user.
 *
 * The key is held back until the caller has the server's answer. Adopting it
 * straight away is how an account that already had a vault could end up
 * locking notes under a second key that was never saved.
 */
export async function prepareVault(
  password: string,
  params: ArgonParams = DEFAULT_ARGON,
  opts: { keepRaw?: boolean } = {},
): Promise<PreparedVault> {
  const vaultRaw = randomBytes(KEY_BYTES);

  const saltPw = randomBytes(16);
  const kekPw = await argonKey(password, saltPw, params);
  const pwWrap = await seal(kekPw, vaultRaw, ctx.vaultWrap("password"));

  const recoveryKey = randomBytes(KEY_BYTES);
  const recSalt = randomBytes(16);
  const kekRec = await hkdfKey(recoveryKey, recSalt, HKDF_INFO.recovery);
  const recWrap = await seal(kekRec, vaultRaw, ctx.vaultWrap("recovery"));

  await proveRecoveryKey(recoveryKey, recSalt, recWrap, vaultRaw);

  let key: CryptoKey | null = await importAesKey(vaultRaw);
  let rawCopy: Uint8Array | null = opts.keepRaw ? vaultRaw.slice() : null;
  const { vaultKeyIdOf } = await import("@/lib/vault/key-id");
  const keyId = await vaultKeyIdOf(vaultRaw);
  wipe(vaultRaw);

  return {
    record: {
      argon: params,
      saltPw: toArrayBuffer(saltPw),
      pwWrap: { ct: toArrayBuffer(pwWrap.ct), iv: toArrayBuffer(pwWrap.iv) },
      recWrap: {
        hkdfSalt: toArrayBuffer(recSalt),
        ct: toArrayBuffer(recWrap.ct),
        iv: toArrayBuffer(recWrap.iv),
      },
    },
    recoveryKey,
    keyId,
    adopt() {
      if (!key) throw new Error("This vault key was already used or thrown away.");
      vault.adopt(key);
      key = null;
    },
    discard() {
      key = null;
      recoveryKey.fill(0);
      if (rawCopy) wipe(rawCopy);
      rawCopy = null;
    },
    takeRaw() {
      const taken = rawCopy;
      rawCopy = null;
      return taken;
    },
  };
}

/**
 * Proves that a recovery key, as it will be shown, opens the vault key.
 *
 * A display bug once cut every recovery key short, and no test noticed
 * because they all used the raw bytes rather than the text a person copies.
 */
async function proveRecoveryKey(
  recoveryKey: Uint8Array,
  salt: Uint8Array,
  wrapped: { ct: Uint8Array; iv: Uint8Array },
  vaultRaw: Uint8Array,
): Promise<void> {
  const shown = parseRecoveryKey(formatRecoveryKey(recoveryKey));
  if (!shown.ok) throw new Error("The recovery key would not read back.");
  const reopened = await open(
    await hkdfKey(shown.key, salt, HKDF_INFO.recovery),
    wrapped.ct,
    wrapped.iv,
    ctx.vaultWrap("recovery"),
  );
  const matches =
    reopened.byteLength === vaultRaw.byteLength &&
    reopened.every((byte, i) => byte === vaultRaw[i]);
  wipe(reopened);
  if (!matches) throw new Error("The recovery key does not open the vault.");
}

/**
 * Creates the vault on the server and only then starts using its key.
 *
 * `store` sends the record to the server. The order is the whole point: if an
 * account already has a vault ("already"), or the request fails, the new key
 * is thrown away and the existing vault stays the only one.
 */
export async function setUpVault(
  password: string,
  store: (record: PreparedVault["record"]) => Promise<{ status: "ok" | "already" }>,
  params: ArgonParams = DEFAULT_ARGON,
  opts: { keepRaw?: boolean } = {},
): Promise<
  | { status: "ok"; recoveryKey: Uint8Array; recWrapIv: ArrayBuffer; raw: Uint8Array | null }
  | { status: "already" }
> {
  const prepared = await prepareVault(password, params, opts);
  let result: { status: "ok" | "already" };
  try {
    result = await store(prepared.record);
  } catch (cause) {
    prepared.discard();
    throw cause;
  }
  if (result.status !== "ok") {
    prepared.discard();
    return { status: "already" };
  }
  prepared.adopt();
  // The account's key from now on, on this device (see trustVaultKey).
  const { rememberVaultKeyId } = await import("@/lib/vault/key-id");
  await rememberVaultKeyId(prepared.keyId).catch(() => undefined);
  return {
    status: "ok",
    recoveryKey: prepared.recoveryKey,
    recWrapIv: prepared.record.recWrap.iv,
    raw: prepared.takeRaw(),
  };
}

async function adoptFrom(
  kek: CryptoKey,
  wrapped: Sealed,
  method: "password" | "recovery" | "passkey" | "device",
) {
  const raw = await open(kek, toBytes(wrapped.ct), toBytes(wrapped.iv), ctx.vaultWrap(method));
  try {
    // Not a key other than the one this device opened before (key-id.ts).
    const { trustVaultKey } = await import("@/lib/vault/key-id");
    await trustVaultKey(raw);
    vault.adopt(await importAesKey(raw));
  } finally {
    wipe(raw);
  }
}

export async function unlockWithPassword(record: VaultRecord, password: string): Promise<void> {
  const kek = await argonKey(password, toBytes(record.saltPw), record.argon);
  await adoptFrom(kek, record.pwWrap, "password");
}

export async function unlockWithRecoveryKey(
  record: VaultRecord,
  recoveryKey: Uint8Array,
): Promise<void> {
  if (!record.recWrap) throw new Error("リカバリーキーが設定されていません。");
  const kek = await hkdfKey(recoveryKey, toBytes(record.recWrap.hkdfSalt), HKDF_INFO.recovery);
  await adoptFrom(kek, { ct: record.recWrap.ct, iv: record.recWrap.iv }, "recovery");
}

export async function unlockWithPrf(
  entry: VaultRecord["passkeys"][number],
  prfOutput: Uint8Array,
): Promise<void> {
  const kek = await hkdfKey(prfOutput, toBytes(entry.hkdfSalt), HKDF_INFO.passkey);
  await adoptFrom(kek, { ct: entry.ct, iv: entry.iv }, "passkey");
}

/** A copy of the vault key under the computer's own secret (vault/device-unlock.ts). */
export type DeviceWrap = { hkdfSalt: ArrayBuffer; ct: ArrayBuffer; iv: ArrayBuffer };

/** Wraps the vault key in `vaultRaw` under the computer's secret. */
export async function wrapForDevice(secret: Uint8Array, vaultRaw: Uint8Array): Promise<DeviceWrap> {
  const hkdfSalt = randomBytes(16);
  const kek = await hkdfKey(secret, hkdfSalt, HKDF_INFO.device);
  const wrapped = await seal(kek, vaultRaw, ctx.vaultWrap("device"));
  return {
    hkdfSalt: toArrayBuffer(hkdfSalt),
    ct: toArrayBuffer(wrapped.ct),
    iv: toArrayBuffer(wrapped.iv),
  };
}

/** Opens the vault with the computer's secret and its copy of the vault key. */
export async function unlockWithDevice(wrap: DeviceWrap, secret: Uint8Array): Promise<void> {
  const kek = await hkdfKey(secret, toBytes(wrap.hkdfSalt), HKDF_INFO.device);
  await adoptFrom(kek, { ct: wrap.ct, iv: wrap.iv }, "device");
}

/**
 * Re-wraps the *same* vault key under a new password. Note contents are keyed
 * separately, so changing a password never rewrites a single document.
 */
export async function rewrapWithPassword(
  record: VaultRecord,
  currentPassword: string,
  nextPassword: string,
  params: ArgonParams = DEFAULT_ARGON,
): Promise<{ argon: ArgonParams; saltPw: ArrayBuffer; pwWrap: Sealed }> {
  const currentKek = await argonKey(currentPassword, toBytes(record.saltPw), record.argon);
  const raw = await trusted(
    await open(
      currentKek,
      toBytes(record.pwWrap.ct),
      toBytes(record.pwWrap.iv),
      ctx.vaultWrap("password"),
    ),
  );
  const saltPw = randomBytes(16);
  const nextKek = await argonKey(nextPassword, saltPw, params);
  const pwWrap = await seal(nextKek, raw, ctx.vaultWrap("password"));
  wipe(raw);
  return {
    argon: params,
    saltPw: toArrayBuffer(saltPw),
    pwWrap: { ct: toArrayBuffer(pwWrap.ct), iv: toArrayBuffer(pwWrap.iv) },
  };
}

/** Wraps the currently unlocked vault key under a passkey's PRF output. */
export async function wrapForPasskey(
  prfOutput: Uint8Array,
  vaultRaw: Uint8Array,
): Promise<{ hkdfSalt: ArrayBuffer; ct: ArrayBuffer; iv: ArrayBuffer }> {
  const hkdfSalt = randomBytes(16);
  const kek = await hkdfKey(prfOutput, hkdfSalt, HKDF_INFO.passkey);
  const wrapped = await seal(kek, vaultRaw, ctx.vaultWrap("passkey"));
  return {
    hkdfSalt: toArrayBuffer(hkdfSalt),
    ct: toArrayBuffer(wrapped.ct),
    iv: toArrayBuffer(wrapped.iv),
  };
}

/**
 * Recovers the raw vault key from a factor the user just proved.
 *
 * Registering a passkey needs the raw bytes to wrap them again, and the session
 * key is deliberately non-extractable, so the caller re-derives them from a
 * password or recovery key rather than reading them out of memory.
 */
export async function extractVaultRaw(
  record: VaultRecord,
  factor: { password: string } | { recoveryKey: Uint8Array },
): Promise<Uint8Array> {
  return trusted(await openRecordRaw(record, factor));
}

/** A raw vault key, once it is the one this device opened before (key-id.ts). */
async function trusted(raw: Uint8Array): Promise<Uint8Array> {
  try {
    const { trustVaultKey } = await import("@/lib/vault/key-id");
    await trustVaultKey(raw);
    return raw;
  } catch (cause) {
    wipe(raw);
    throw cause;
  }
}

async function openRecordRaw(
  record: VaultRecord,
  factor: { password: string } | { recoveryKey: Uint8Array },
): Promise<Uint8Array> {
  if ("password" in factor) {
    const kek = await argonKey(factor.password, toBytes(record.saltPw), record.argon);
    return open(
      kek,
      toBytes(record.pwWrap.ct),
      toBytes(record.pwWrap.iv),
      ctx.vaultWrap("password"),
    );
  }
  if (!record.recWrap) throw new Error("リカバリーキーが設定されていません。");
  const kek = await hkdfKey(
    factor.recoveryKey,
    toBytes(record.recWrap.hkdfSalt),
    HKDF_INFO.recovery,
  );
  return open(
    kek,
    toBytes(record.recWrap.ct),
    toBytes(record.recWrap.iv),
    ctx.vaultWrap("recovery"),
  );
}

/** The raw vault key from any factor, including a passkey's PRF output. */
export async function openVaultRaw(
  record: VaultRecord,
  factor:
    | { password: string }
    | { recoveryKey: Uint8Array }
    | { prf: { entry: VaultRecord["passkeys"][number]; output: Uint8Array } },
): Promise<Uint8Array> {
  if ("prf" in factor) {
    const { entry, output } = factor.prf;
    const kek = await hkdfKey(output, toBytes(entry.hkdfSalt), HKDF_INFO.passkey);
    return trusted(await open(kek, toBytes(entry.ct), toBytes(entry.iv), ctx.vaultWrap("passkey")));
  }
  return extractVaultRaw(record, factor);
}

/**
 * A new recovery key for the vault key in `raw`, proven to open it exactly as
 * it will be shown. The vault key itself stays the same, so nothing locked
 * has to be encrypted again: only this one wrapping is replaced.
 */
export async function issueRecoveryWrap(raw: Uint8Array): Promise<{
  recWrap: { hkdfSalt: ArrayBuffer; ct: ArrayBuffer; iv: ArrayBuffer };
  recoveryKey: Uint8Array;
}> {
  const recoveryKey = randomBytes(KEY_BYTES);
  const salt = randomBytes(16);
  const kek = await hkdfKey(recoveryKey, salt, HKDF_INFO.recovery);
  const wrapped = await seal(kek, raw, ctx.vaultWrap("recovery"));
  await proveRecoveryKey(recoveryKey, salt, wrapped, raw);
  return {
    recWrap: {
      hkdfSalt: toArrayBuffer(salt),
      ct: toArrayBuffer(wrapped.ct),
      iv: toArrayBuffer(wrapped.iv),
    },
    recoveryKey,
  };
}

/** Whether a recovery key opens this vault. The vault stays as it is. */
export async function verifyRecoveryKey(
  record: VaultRecord,
  recoveryKey: Uint8Array,
): Promise<boolean> {
  try {
    wipe(await extractVaultRaw(record, { recoveryKey }));
    return true;
  } catch {
    return false;
  }
}

/** The vault key in `raw`, wrapped under a new password. */
export async function rewrapPasswordFromRaw(
  raw: Uint8Array,
  nextPassword: string,
  params: ArgonParams = DEFAULT_ARGON,
): Promise<{ argon: ArgonParams; saltPw: ArrayBuffer; pwWrap: Sealed }> {
  const saltPw = randomBytes(16);
  const kek = await argonKey(nextPassword, saltPw, params);
  const pwWrap = await seal(kek, raw, ctx.vaultWrap("password"));
  return {
    argon: params,
    saltPw: toArrayBuffer(saltPw),
    pwWrap: { ct: toArrayBuffer(pwWrap.ct), iv: toArrayBuffer(pwWrap.iv) },
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}
