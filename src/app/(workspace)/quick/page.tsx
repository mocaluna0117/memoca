import type { Metadata } from "next";
import { QuickPage } from "@/components/notes/quick-page";
import { t } from "@/lib/i18n/ja";

export const metadata: Metadata = { title: t.nav.quick };

export default function Page() {
  return <QuickPage />;
}
