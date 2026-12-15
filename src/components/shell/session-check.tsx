"use client";

import { useEffect, useRef } from "react";
import { useSession } from "@/lib/auth/client";
import { HOME, safeNext, signInReturningTo } from "@/lib/auth/next";
import { SHELL_CACHE } from "@/lib/db/caches";
import { sessionVerdict } from "@/lib/pwa/shells";
import { flushAll } from "@/lib/sync/docs";

/** When this tab last loaded itself again for someone else's session (sessionStorage). */
const RELOADED_AT = "memoca:reloaded-for-session";
/** Not again within this long: a page made for the wrong account once more would mean a loop. */
const RELOAD_AT_MOST_EVERY_MS = 60_000;

/**
 * What the server settled as it rendered the workspace, before the page was
 * sent, settled again by the page: it may have come from the copy the
 * service worker keeps (src/app/sw.ts), opened before the server was asked.
 *
 * At the first answer to who is signed in (better-auth's, which the page
 * asks for anyway), and only then, as the server's check was at the load:
 * - no one (the server said so; a failure to answer says nothing): off to
 *   sign in, and back here after, as the server would have sent it;
 * - someone other than the page was made for (`signedInAs`): the kept
 *   shells let go, and the page loaded again, from the server, for them.
 *   The worker lets them go as anyone signs in; this is in case it did not.
 * Later, the sign-in lapsing is the sync's to tell (sync-badge.tsx), as
 * before, rather than a page taken away mid-sentence.
 */
export function SessionCheck({ signedInAs }: { signedInAs: string | null }) {
  const { data, error, isPending } = useSession();
  const settled = useRef(false);

  useEffect(() => {
    if (settled.current || isPending) return;
    settled.current = true;
    const verdict = sessionVerdict({ data, error }, signedInAs);
    if (verdict === "signedOut") {
      const here = safeNext(window.location.pathname + window.location.search) ?? HOME;
      // What was typed in the moment the page was up is stored before it goes.
      void flushAll()
        .catch(() => undefined)
        .finally(() => window.location.replace(signInReturningTo(here)));
      return;
    }
    if (verdict === "someoneElse") {
      const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0);
      if (Date.now() - last < RELOAD_AT_MOST_EVERY_MS) return;
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
      void Promise.all([
        flushAll().catch(() => undefined),
        typeof caches === "undefined" ? false : caches.delete(SHELL_CACHE).catch(() => false),
      ]).finally(() => window.location.reload());
    }
  }, [data, error, isPending, signedInAs]);

  return null;
}
