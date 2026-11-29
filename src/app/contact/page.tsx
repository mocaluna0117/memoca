import type { Metadata } from "next";
import Link from "next/link";
import { PublicContact } from "@/app/contact/public-contact";
import { t } from "@/lib/i18n/ja";

export const metadata: Metadata = { title: "お問い合わせ" };

/** お問い合わせ, for anyone: from the front page, signed in or not. */
export default function ContactPage() {
  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 px-5 py-12 leading-relaxed">
      <Link href="/" className="text-muted-foreground text-sm hover:underline">
        ← {t.app.name}
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">お問い合わせ</h1>
      <p className="text-muted-foreground text-sm">
        Memoca の作者に届きます。ログインできないとき、使い方で分からないこと、不具合、ほしい機能など、何でも送ってください。
      </p>
      <PublicContact />
    </main>
  );
}
