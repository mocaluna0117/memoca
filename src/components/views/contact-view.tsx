"use client";

import { useSearchParams } from "next/navigation";
import { ContactForm } from "@/components/contact/contact-form";
import { useSync } from "@/components/providers/sync-provider";
import { MobileHeader } from "@/components/shell/app-shell";
import { contactFrom } from "@/lib/contact";
import { t } from "@/lib/i18n/ja";

/** お問い合わせ in the app: answered at the account's address. */
export default function ContactView() {
  const { me } = useSync();
  const from = contactFrom(useSearchParams().get("from"));
  return (
    <div className="flex flex-1 flex-col">
      <MobileHeader title={t.nav.contact} />
      <div className="mx-auto w-full max-w-2xl flex-1 px-4 py-4 sm:px-6 sm:py-6">
        <h1 className="text-lg font-semibold tracking-tight">{t.nav.contact}</h1>
        <p className="mb-6 text-sm text-muted-foreground">
          Memoca の作者に届きます。使い方で分からないこと、不具合、ほしい機能など、何でも送ってください。
        </p>
        {me ? <ContactForm from={from} accountEmail={me.email} /> : null}
      </div>
    </div>
  );
}
