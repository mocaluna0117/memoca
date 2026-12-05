/**
 * How long the text and how large the sealed bytes a client may send for a
 * note's or folder's details: names, titles, previews, ids, stamps' device
 * ids, sort keys, wrapped keys.
 *
 * None of these is counted against the quota, and nothing else held them to
 * a size, so one request could store megabytes in a row's details. The app
 * itself sends far less (names and titles up to 120 characters, previews up
 * to 160, ids of 36 or 46, keys of 48 bytes, nonces of 12), so only a
 * request made by hand is refused.
 */
export const MAX_TEXT = 1000;
/**
 * An id of a note, folder, file, op or device: the app's are 36 characters
 * (46 with a prefix). Every row carries some, and the rows that every
 * account's daily and hourly jobs read through were made large with them.
 */
export const MAX_ID = 128;
/**
 * Sort keys grow by about one character for every six items put at the same
 * place (lib/sortkey on the client): this many is tens of thousands of moves.
 */
export const MAX_SORT_KEY = 4096;
/** A sealed name, title, file's details or key: what seals 1000 characters, with room to spare. */
export const MAX_SEALED_BYTES = 4 * 1024;
/** An AES-GCM nonce is 12 bytes. */
export const MAX_IV_BYTES = 32;

/** Fields whose strings are sort keys. */
const SORT_KEYS = new Set(["sortKey", "pinKey", "key"]);
/** Fields whose strings, or the strings in their lists, are ids. */
const IDS = new Set([
  "noteId",
  "folderId",
  "parentId",
  "attachmentId",
  "opId",
  "deviceId",
  "noteIds",
  "folderIds",
  "refs",
  "original",
  "copy",
]);
/**
 * A passkey's credential id, base64url: up to 1023 bytes by the WebAuthn
 * standard, though the ones seen are 22 characters.
 */
const MAX_CREDENTIAL_ID = 1400;
/** Fields whose bytes are a nonce. */
const IVS = new Set(["iv", "contentIv", "recWrapIv"]);
/** Fields whose bytes are a note's body, held to their own limits. */
const BODIES = new Set(["payload"]);

/**
 * Whether every string and every byte string in `value` is within the
 * limits above, looked for at any depth; and every number is a number (not
 * NaN or infinite, which a request made by hand can send and every sum and
 * comparison they meet would go wrong with).
 */
export function withinLimits(value: unknown, field = ""): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    if (SORT_KEYS.has(field)) return value.length <= MAX_SORT_KEY;
    if (IDS.has(field)) return value.length <= MAX_ID;
    return value.length <= (field === "credentialId" ? MAX_CREDENTIAL_ID : MAX_TEXT);
  }
  if (value instanceof ArrayBuffer) {
    if (BODIES.has(field)) return true;
    return value.byteLength <= (IVS.has(field) ? MAX_IV_BYTES : MAX_SEALED_BYTES);
  }
  if (Array.isArray(value)) return value.every((item) => withinLimits(item, field));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(([key, item]) => withinLimits(item, key));
  }
  return true;
}
