import { getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";

/** The vault key this device opened before, for the account signed in then. */
type Known = { userKey: string | null; id: string };

/** A vault key other than the one this device has opened for the account. */
export class VaultKeyChangedError extends Error {
  constructor() {
    super("not the vault key this device opened before");
    this.name = "VaultKeyChangedError";
  }
}

/** What a vault key is known by: a hash of it, under a name of its own. */
export async function vaultKeyIdOf(raw: Uint8Array): Promise<string> {
  const label = new TextEncoder().encode("memoca-vault-id\0");
  const data = new Uint8Array(label.byteLength + raw.byteLength);
  data.set(label);
  data.set(raw, label.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  data.fill(0);
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Checks a vault key about to be used against the one this device opened
 * before for the account, and remembers it the first time.
 *
 * An account's vault key never changes: a password or recovery key changed
 * wraps the same key again, and a vault is never replaced. Its wraps come
 * from the server, though, and one the server made with a key of its own
 * (around a password it guessed right) would have every note locked from
 * then on readable to it. Kept on this device until it forgets the account
 * (resetLocalData): signed in afresh, the first key opened is taken.
 */
export async function trustVaultKey(raw: Uint8Array): Promise<void> {
  const id = await vaultKeyIdOf(raw);
  const userKey = await getMeta<string | null>(META.userKey, null);
  const known = await getMeta<Known | null>(META.vaultKeyId, null);
  if (known && known.userKey === userKey) {
    if (known.id !== id) throw new VaultKeyChangedError();
    return;
  }
  await setMeta(META.vaultKeyId, { userKey, id } satisfies Known);
}

/** A vault made on this device, its key the account's from now on. */
export async function rememberVaultKeyId(id: string): Promise<void> {
  const userKey = await getMeta<string | null>(META.userKey, null);
  await setMeta(META.vaultKeyId, { userKey, id } satisfies Known);
}
