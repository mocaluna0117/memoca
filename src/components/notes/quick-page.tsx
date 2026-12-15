import { Suspense } from "react";
import { QuickCapture } from "@/components/notes/quick-capture";

/**
 * The quick note as a page: its own route's (app/(workspace)/quick), and
 * the workspace's in place of the workspace, moved to by the address alone
 * (components/shell/app-or-quick).
 */
export function QuickPage() {
  return (
    <Suspense fallback={null}>
      <QuickCapture />
    </Suspense>
  );
}
