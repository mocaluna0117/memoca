import { v } from "convex/values";

/**
 * Where an inquiry was sent from: which of the app's ways to お問い合わせ
 * (src/lib/contact.ts CONTACT_FROM, in the same order), so the admins know
 * what the person was looking at.
 */
export const inquiryFromValidator = v.union(
  v.literal("settings"),
  v.literal("help"),
  v.literal("top"),
  v.literal("palette"),
  v.literal("sidebar"),
  v.literal("app"),
);

/** The longest an inquiry may be, in characters. */
export const MAX_INQUIRY_LENGTH = 4000;

/** The longest address a person may give to be answered at (RFC 5321). */
export const MAX_EMAIL_LENGTH = 254;
