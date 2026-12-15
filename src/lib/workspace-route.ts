/**
 * The workspace's pages: the notes (/app) and the others under it, which
 * are one route (app/(workspace)/app/[[...view]]) drawn by the page itself
 * from its address (components/shell/workspace-views). Moving between them
 * changes the address and nothing more: no request to the server, which
 * is far (the server answers from the US), and every one of them is drawn
 * from this device's data anyway.
 */
export const WORKSPACE_VIEWS = ["search", "trash", "settings", "news", "help", "contact", "admin"] as const;
export type WorkspaceView = "" | (typeof WORKSPACE_VIEWS)[number];

/** Which of the workspace's pages an address is: "" the notes, null none of them. */
export function workspaceView(pathname: string): WorkspaceView | null {
  if (pathname === "/app" || pathname === "/app/") return "";
  const match = /^\/app\/([^/]+)\/?$/.exec(pathname);
  const name = match?.[1];
  return name && (WORKSPACE_VIEWS as readonly string[]).includes(name) ? (name as WorkspaceView) : null;
}

/** Whether the route's segments (after /app) are one of its pages. */
export function isWorkspaceSegments(segments: readonly string[] | undefined): boolean {
  return workspaceView(`/app${segments?.length ? `/${segments.join("/")}` : ""}`) !== null;
}

/**
 * The quick note's address. Its own route, loaded as a page (its window,
 * the desktop app's, an address opened); and drawn by the workspace's route
 * too, in place of the workspace, once moved to from one of its pages
 * (components/shell/app-or-quick): the phone's bottom bar waited for the
 * server each way, 0.5 s or more from Japan, for a page drawn from this
 * device's data.
 */
export const QUICK_PATH = "/quick";

/** How many of the workspace's routes are up, to draw the quick note by its address alone. */
let routesUp = 0;

/** The workspace's route up (AppOrQuick, as it is mounted): let go of by what it returns. */
export function workspaceRouteUp(): () => void {
  routesUp += 1;
  let up = true;
  return () => {
    if (up) routesUp -= 1;
    up = false;
  };
}

/** An address the workspace's route draws: one of its pages, or the quick note. */
const drawnByWorkspace = (pathname: string) => workspaceView(pathname) !== null || pathname === QUICK_PATH;

/**
 * Goes to `href` in place, by the address alone, when both here and there
 * are drawn by the workspace's route, and says whether it did: its pages,
 * and the quick note while that route is up (not the quick note's own,
 * loaded as a page). Else the router has to: another route (sign-in, the
 * quick note from its own), or from one.
 */
export function moveWithinWorkspace(href: string, { replace = false } = {}): boolean {
  if (typeof window === "undefined") return false;
  const here = window.location;
  const target = new URL(href, here.href);
  if (target.origin !== here.origin) return false;
  if (!drawnByWorkspace(here.pathname) || !drawnByWorkspace(target.pathname)) return false;
  if ((here.pathname === QUICK_PATH || target.pathname === QUICK_PATH) && routesUp === 0) return false;
  const path = target.pathname + target.search + target.hash;
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  return true;
}
