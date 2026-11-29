/**
 * Where お問い合わせ was opened from (convex/lib/inquiry.ts
 * inquiryFromValidator, in the same order): sent with each inquiry, so the
 * admins know what the person was looking at.
 */
export const CONTACT_FROM = ["settings", "help", "top", "palette", "sidebar", "app"] as const;
export type ContactFrom = (typeof CONTACT_FROM)[number];

/** Each, as the admin screen names it. */
export const CONTACT_FROM_LABEL: Record<ContactFrom, string> = {
  settings: "設定",
  help: "使い方",
  top: "トップページ",
  palette: "コマンドパレット",
  sidebar: "サイドバー",
  app: "アプリ",
};

/** Where a page's address (its `from`) says it was opened from; "app" for anything else. */
export function contactFrom(value: string | null | undefined): ContactFrom {
  return (CONTACT_FROM as readonly string[]).includes(value ?? "") ? (value as ContactFrom) : "app";
}

/** The app's お問い合わせ, opened from here. */
export const contactHref = (from: ContactFrom) => `/app/contact?from=${from}`;

/** The longest an inquiry may be (convex/lib/inquiry.ts MAX_INQUIRY_LENGTH). */
export const MAX_CONTACT_LENGTH = 4000;
