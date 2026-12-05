/** The shortest and longest wait taken from the server's refusal. */
const SHORTEST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60 * 60_000;
/** The wait when the refusal does not say how long. */
const DEFAULT_WAIT_MS = 60_000;

/**
 * How long to wait before sending again, when the server refused a call
 * for the account having sent too much in a short while (RATE_LIMITED,
 * convex/lib/rateLimits); null for any other error. Nothing sent was
 * wrong: sent again as it was, after the wait.
 */
export function rateLimitedFor(error: unknown): number | null {
  const data = (error as { data?: unknown } | null)?.data as
    { code?: unknown; retryAfter?: unknown } | undefined;
  if (data?.code !== "RATE_LIMITED") return null;
  const wait =
    typeof data.retryAfter === "number" && Number.isFinite(data.retryAfter)
      ? data.retryAfter
      : DEFAULT_WAIT_MS;
  return Math.min(Math.max(wait, SHORTEST_WAIT_MS), LONGEST_WAIT_MS);
}
