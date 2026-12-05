import { HOUR, type RateLimitConfig, RateLimiter } from "@convex-dev/rate-limiter";
import { ConvexError } from "convex/values";
import { components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

const MiB = 1024 * 1024;

/**
 * How much one account may write in a while: far above what using Memoca
 * takes, so that only a runaway client or a script meets it, and what one
 * account can make the deployment store and write stays bounded. Each is a
 * token bucket: `capacity` at once, then `rate` an hour.
 */
export const LIMITS = {
  /**
   * Bytes of a note's contents sent: edits (sync.push), and a note put in
   * whole (notes.compact, vault.lockNote and unlockNote, inline up to
   * 900 KB). A day of typing is well under a megabyte.
   */
  noteBytes: { kind: "token bucket", rate: 128 * MiB, period: HOUR, capacity: 32 * MiB },
  /**
   * Files put in storage, one upload URL each (attachments.reserve,
   * notes.snapshotUploadUrl): a folder of a few hundred images locked, or
   * converted, at once.
   */
  uploads: { kind: "token bucket", rate: 2000, period: HOUR, capacity: 500 },
  /**
   * The Todo's reminders written, each with its schedule (reminders.replace,
   * sent whole as the Todo changes, at least one a call): a whole Todo of
   * them (MAX_REMINDERS) at once.
   */
  reminders: { kind: "token bucket", rate: 2000, period: HOUR, capacity: 500 },
  /**
   * A note's versions kept (versions.save): one every ten minutes a note
   * while it is edited, and one before each restore. Past this, one is
   * simply not kept this time ("tooSoon"), never an error.
   */
  versions: { kind: "token bucket", rate: 60, period: HOUR, capacity: 20 },
  /**
   * Permanent deletes asked for (trash.purge): one per item deleted from the
   * trash screen, or the whole trash at once, and each closed quick tab of a
   * locked note. Each starts work that goes on after the call.
   */
  purges: { kind: "token bucket", rate: 600, period: HOUR, capacity: 100 },
  /**
   * Changes to the vault's record (vault.setup, rewrap, addPasskey,
   * markRecoveryChecked): a new password, recovery key or passkey now and
   * then.
   */
  vaultWrites: { kind: "token bucket", rate: 60, period: HOUR, capacity: 20 },
} satisfies Record<string, RateLimitConfig & { capacity: number }>;

export type LimitName = keyof typeof LIMITS;

const limiter = new RateLimiter(components.rateLimiter, LIMITS);

/** What each op of a push is counted as at least, as well as its bytes. */
export const PER_OP_BYTES = 1024;

/**
 * Takes `count` of the account's `name` limit, or throws RATE_LIMITED with
 * how long to wait (`retryAfter`, in milliseconds), the mutation then
 * writing nothing. A count past the bucket's capacity is taken as the whole
 * of it: it could never be had otherwise.
 */
export async function spend(
  ctx: MutationCtx,
  name: LimitName,
  userId: Id<"users">,
  count = 1,
): Promise<void> {
  const taken = Math.min(Math.max(1, Math.ceil(count)), LIMITS[name].capacity);
  const { ok, retryAfter } = await limiter.limit(ctx, name, { key: userId, count: taken });
  if (!ok) {
    throw new ConvexError({
      code: "RATE_LIMITED",
      message: "短い時間に多くの変更が送られました。しばらくしてから、もう一度お試しください。",
      retryAfter: Math.ceil(retryAfter ?? 60_000),
    });
  }
}

/** Takes one of the account's `name` limit, if there is one to take: whether there was. Nothing thrown. */
export async function tryToSpend(
  ctx: MutationCtx,
  name: LimitName,
  userId: Id<"users">,
): Promise<boolean> {
  const { ok } = await limiter.limit(ctx, name, { key: userId });
  return ok;
}

/**
 * The bytes a value sent to a function weighs, about: its bytes and
 * strings, and a little for anything else.
 */
/** The bytes a string is stored as: counted by its length, one of three was counted. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function bytesIn(value: unknown, depth = 0): number {
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value === "string") return utf8Length(value);
  if (value === null || typeof value !== "object" || depth > 8) return 8;
  let total = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    total += bytesIn(item, depth + 1);
  }
  return total;
}
