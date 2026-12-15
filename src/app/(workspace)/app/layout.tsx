import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AppOrQuick } from "@/components/shell/app-or-quick";

export const metadata: Metadata = { title: "メモ" };

export default function AppLayout({ children }: { children: ReactNode }) {
  return <AppOrQuick>{children}</AppOrQuick>;
}
