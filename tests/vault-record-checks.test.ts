import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ARGON_LIMITS, DEFAULT_ARGON, argonKey } from "@/lib/crypto/primitives";
import {
  extractVaultRaw,
  prepareVault,
  rewrapWithPassword,
  setUpVault,
  unlockWithPassword,
  vault,
  type VaultRecord,
} from "@/lib/crypto/vault";
import { resetLocalData, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { FAST_ARGON } from "./helpers/seed";

/*
 * A vault's record comes from the server. A record made with Argon2
 * settings far cheaper to guess against is refused before any password is
 * tried with it; and a vault key other than the one this device opened
 * before for the account (a wrap the server made around a password it
 * guessed) is never used.
 */

const lowered = { ...ARGON_LIMITS };

beforeEach(async () => {
  await resetLocalData();
  await setMeta(META.userKey, "user-1");
});

afterEach(() => {
  Object.assign(ARGON_LIMITS, lowered);
  vault.lock();
});

const asRecord = (prepared: Awaited<ReturnType<typeof prepareVault>>) =>
  ({ ...prepared.record, passkeys: [] }) as unknown as VaultRecord;

test("settings below what every vault is made with are refused, not computed", async () => {
  // The floor as a real device has it.
  ARGON_LIMITS.minM = DEFAULT_ARGON.m;
  ARGON_LIMITS.minT = DEFAULT_ARGON.t;
  const salt = new Uint8Array(16);
  for (const params of [
    { m: 8, t: 1, p: 1 },
    { m: DEFAULT_ARGON.m, t: 1, p: 1 },
    { m: DEFAULT_ARGON.m / 2, t: 3, p: 1 },
    { m: 4_194_304, t: 3, p: 1 },
    { m: DEFAULT_ARGON.m, t: 3, p: 0 },
    { m: 65536.5, t: 3, p: 1 },
  ]) {
    await expect(argonKey("hunter2", salt, params), JSON.stringify(params)).rejects.toMatchObject({
      name: "ArgonParamsError",
    });
  }
});

test("a vault key other than the one opened here before is refused, the vault left closed", async () => {
  // Made here: its key the account's from the moment the server has it.
  let stored: VaultRecord | null = null;
  const made = await setUpVault(
    "correct horse battery staple",
    async (record) => {
      stored = { ...record, passkeys: [] } as unknown as VaultRecord;
      return { status: "ok" };
    },
    FAST_ARGON,
  );
  expect(made.status).toBe("ok");
  vault.lock();
  await unlockWithPassword(stored!, "correct horse battery staple");
  expect(vault.isUnlocked).toBe(true);
  vault.lock();

  // A record the server made with a key of its own, around a guessed password.
  const swapped = await prepareVault("hunter2", FAST_ARGON);
  swapped.discard();
  await expect(unlockWithPassword(asRecord(swapped), "hunter2")).rejects.toMatchObject({
    name: "VaultKeyChangedError",
  });
  expect(vault.isUnlocked).toBe(false);
  // Nor read out to be wrapped again under a new password.
  await expect(extractVaultRaw(asRecord(swapped), { password: "hunter2" })).rejects.toMatchObject({
    name: "VaultKeyChangedError",
  });
  await expect(
    rewrapWithPassword(asRecord(swapped), "hunter2", "new password", FAST_ARGON),
  ).rejects.toMatchObject({ name: "VaultKeyChangedError" });
});

test("a device that has forgotten the account takes the first key it opens", async () => {
  const theirs = await prepareVault("hunter2", FAST_ARGON);
  theirs.discard();
  await unlockWithPassword(asRecord(theirs), "hunter2");
  expect(vault.isUnlocked).toBe(true);
});
