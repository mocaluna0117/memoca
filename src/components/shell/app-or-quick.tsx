"use client";

import { usePathname } from "next/navigation";
import { type ComponentType, type ReactNode, Suspense, lazy, useEffect, useLayoutEffect } from "react";
import { WorkspaceShell } from "@/components/shell/workspace-shell";
import { t } from "@/lib/i18n/ja";
import { QUICK_PATH, workspaceRouteUp } from "@/lib/workspace-route";

/** Where the bottom bar is shown (MobileNav, md:hidden): the quick note is moved to in place. */
const NARROW = "(max-width: 767px)";

/** The quick note's code, fetched on its own: the workspace's own is not made any larger by it. */
let Loaded: ComponentType | null = null;
const fetchQuick = () =>
  import("@/components/notes/quick-page").then(({ QuickPage }) => {
    Loaded = QuickPage;
    return { default: QuickPage };
  });
const LazyQuick = lazy(fetchQuick);

/**
 * The workspace's route (/app and its pages), drawing the quick note in
 * place of the workspace when the address is the quick note's: moved to
 * from here (lib/workspace-route moveWithinWorkspace), by the address alone,
 * the server not asked, and back the same way. What is drawn is the quick
 * note's own route's page, nothing of the workspace around it, as that
 * route was moved to before.
 */
export function AppOrQuick({ children }: { children: ReactNode }) {
  const quick = usePathname() === QUICK_PATH;
  useEffect(() => workspaceRouteUp(), []);

  // Its code fetched once the workspace is up, while nothing else is going
  // on, where the bottom bar may take one there: not on a wider screen (a
  // window of its own), nor in the desktop app (its own window).
  useEffect(() => {
    if (!window.matchMedia(NARROW).matches || window.memocaShell) return;
    const fetchIt = () => void fetchQuick().catch(() => {});
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(fetchIt, { timeout: 5000 });
      return () => cancelIdleCallback(handle);
    }
    const timer = setTimeout(fetchIt, 2000);
    return () => clearTimeout(timer);
  }, []);

  return quick ? <QuickInPlace /> : <WorkspaceShell>{children}</WorkspaceShell>;
}

/** The quick note, here: named as its own page is, and from its top, as the router would have it. */
function QuickInPlace() {
  useLayoutEffect(() => {
    const before = document.title;
    document.title = `${t.nav.quick} · ${t.app.name}`;
    window.scrollTo(0, 0);
    return () => {
      document.title = before;
    };
  }, []);
  const Quick = Loaded;
  return Quick ? (
    <Quick />
  ) : (
    <Suspense fallback={null}>
      <LazyQuick />
    </Suspense>
  );
}
