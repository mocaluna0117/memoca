import { webcrypto } from "node:crypto";

// jsdom does not ship WebCrypto; the vault code depends on it.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

// Vaults in tests are made with FAST_ARGON (tests/helpers/seed.ts), far below
// the floor a real vault's record is held to: the floor itself is tested in
// tests/vault-record-checks.test.ts, which puts it back.
const { ARGON_LIMITS } = await import("@/lib/crypto/primitives");
ARGON_LIMITS.minM = 8;
ARGON_LIMITS.minT = 1;
