// The update's signatures (docs/DESKTOP.md), checked as the installed apps
// check them, before they reach a release: made with the key the apps hold
// (tauri.conf.json's plugins.updater.pubkey), over the file as it is, the
// trusted comment unaltered and saying the version (requireSignedVersion).
//
//   node update-signatures.mjs sign-into <pubkey> <version> <latest.json> <dir>
//     Each platform of latest.json given the signature of the file its url
//     names, <dir>/<file>.sig, once that is found good for <dir>/<file>.
//   node update-signatures.mjs check <pubkey> <version> <latest.json> <dir>
//     Each platform's signature in latest.json found good for <dir>/<file>.
//
// <pubkey> is a minisign public key, base64'd, as tauri.conf.json has it; a
// signature is what `tauri signer sign` writes, base64'd as well. Run by
// .github/workflows/desktop.yml, with nothing installed: node's own crypto.

import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const TRUSTED = "trusted comment: ";

/** The lines of a minisign file, base64'd. */
function lines(base64) {
  return Buffer.from(base64.trim(), "base64").toString("utf8").split("\n");
}

/** The key the apps hold: its id and its Ed25519 key. */
function publicKey(base64) {
  const [comment, line] = lines(base64);
  const raw = Buffer.from(line ?? "", "base64");
  if (
    !comment?.startsWith("untrusted comment:") ||
    raw.length !== 42 ||
    raw.subarray(0, 2).toString("latin1") !== "Ed"
  ) {
    throw new Error("not a minisign public key");
  }
  return {
    id: raw.subarray(2, 10),
    key: createPublicKey({
      key: Buffer.concat([ED25519_SPKI, raw.subarray(10)]),
      format: "der",
      type: "spki",
    }),
  };
}

/** Why `signature` is not a good one of `data` for `version` by `pub`, or null. */
function whyNot(pub, version, data, signature) {
  const [untrusted, line, trusted, globalLine] = lines(signature);
  const sig = Buffer.from(line ?? "", "base64");
  const global = Buffer.from(globalLine ?? "", "base64");
  if (
    !untrusted?.startsWith("untrusted comment:") ||
    !trusted?.startsWith(TRUSTED) ||
    sig.length !== 74 ||
    global.length !== 64
  ) {
    return "not a minisign signature";
  }
  if (!sig.subarray(2, 10).equals(pub.id)) return "signed with another key";
  // ED: over the file's BLAKE2b-512 (what tauri signs with); Ed: over the file.
  const algorithm = sig.subarray(0, 2).toString("latin1");
  const signed =
    algorithm === "ED"
      ? createHash("blake2b512").update(data).digest()
      : algorithm === "Ed"
        ? data
        : null;
  if (!signed) return "not a minisign signature";
  const bytes = sig.subarray(10);
  if (!verify(null, signed, pub.key, bytes)) return "not a signature of this file";
  const comment = trusted.slice(TRUSTED.length);
  if (!verify(null, Buffer.concat([bytes, Buffer.from(comment, "utf8")]), pub.key, global)) {
    return "trusted comment altered";
  }
  // As the apps read it (src-tauri/src/updater.rs): tab-separated fields.
  if (!comment.split("\t").includes(`version:${version}`)) return `not signed for ${version}`;
  return null;
}

/** The file each platform's url names: a plain name, nothing that leads out of the folder. */
function fileOf(url) {
  const name = new URL(url).pathname.split("/").pop() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) throw new Error(`not a file name: ${name}`);
  return name;
}

function platforms(latest, version) {
  if (latest.version !== version) throw new Error(`latest.json is for ${latest.version}, not ${version}`);
  const found = Object.entries(latest.platforms ?? {});
  if (found.length === 0) throw new Error("latest.json has no platforms");
  return found;
}

function run([command, pubkey, version, manifest, dir]) {
  if (!["sign-into", "check"].includes(command) || !pubkey || !version || !manifest || !dir) {
    throw new Error("usage: update-signatures.mjs sign-into|check <pubkey> <version> <latest.json> <dir>");
  }
  const pub = publicKey(pubkey);
  const latest = JSON.parse(readFileSync(manifest, "utf8"));
  const bad = [];
  for (const [platform, entry] of platforms(latest, version)) {
    const file = fileOf(entry.url);
    const signature =
      command === "sign-into"
        ? readFileSync(join(dir, `${file}.sig`), "utf8").trim()
        : String(entry.signature ?? "");
    const why = whyNot(pub, version, readFileSync(join(dir, file)), signature);
    if (why) bad.push(`${platform} (${file}): ${why}`);
    else entry.signature = signature;
  }
  if (bad.length > 0) throw new Error(bad.join("\n"));
  if (command === "sign-into") writeFileSync(manifest, `${JSON.stringify(latest, null, 2)}\n`);
  console.log(`${command}: ${Object.keys(latest.platforms).join(", ")} signed for ${version}`);
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
