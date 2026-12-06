/**
 * Where Better Auth sends a sign-in that failed when it no longer knows the
 * page it started from (its state gone, or never given): the sign-in page,
 * which says why in its own words (src/lib/auth/sign-in-errors.ts), with
 * `?error=` a code. Better Auth's own page, /api/auth/error, is not used: it
 * is in English, and drawn with styles the site's policy for /api turns away
 * (vercel.json).
 */
export const signInErrorURL = (siteUrl: string) => `${siteUrl}/sign-in`;
