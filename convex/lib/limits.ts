/**
 * How long the text and how large the sealed bytes a client may send for a
 * note's or folder's details: names, titles, previews, ids, stamps' device
 * ids, sort keys, wrapped keys.
 *
 * None of these is counted against the quota, and nothing else held them to
 * a size, so one request could store megabytes in a row's details. The app
 * itself sends far less (names and titles up to 120 characters, previews up
 * to 160, ids of 36), so only a request made by hand is refused.
 */
export const MAX_TEXT = 2000;
/**
 * Sort keys grow by about one character for every six items put at the same
 * place (lib/sortkey on the client): this many is tens of thousands of moves.
 */
export const MAX_SORT_KEY = 4096;
/** A sealed name, title or key: what seals 2000 characters, many times over. */
export const MAX_SEALED_BYTES = 32 * 1024;

/** Fields whose strings are sort keys. */
const SORT_KEYS = new Set(["sortKey", "key"]);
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
    return value.length <= (SORT_KEYS.has(field) ? MAX_SORT_KEY : MAX_TEXT);
  }
  if (value instanceof ArrayBuffer) {
    return BODIES.has(field) || value.byteLength <= MAX_SEALED_BYTES;
  }
  if (Array.isArray(value)) return value.every((item) => withinLimits(item, field));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(([key, item]) => withinLimits(item, key));
  }
  return true;
}
