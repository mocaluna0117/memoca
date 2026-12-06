import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth/minimal";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";
import { desktopSignIn } from "./lib/desktopSignIn";
import { signInErrorURL } from "./lib/signInErrors";

const siteUrl = process.env.SITE_URL ?? "http://localhost:3100";

/**
 * Email and password exist only so local development and the end-to-end tests
 * can sign in without a Google OAuth client. It is off unless the deployment
 * explicitly opts in, and production never does.
 */
const allowPasswordAuth = process.env.ALLOW_PASSWORD_AUTH === "true";

/**
 * Signing the desktop shell in (docs/STORAGE-AND-DESKTOP.md, D1, and
 * lib/desktopSignIn.ts) is off unless the deployment opts in.
 */
export const allowDesktopSignIn = () => process.env.ALLOW_DESKTOP_SIGN_IN === "true";

export const authComponent = createClient<DataModel>(components.betterAuth);

/**
 * Google is the only sign-in method: sending mail (for password resets and
 * one-time codes) needs a verified sending domain, which this deployment does
 * not have yet. Adding email/password later is a config change here plus a
 * mail provider — no data migration.
 */
export const createAuth = (ctx: GenericCtx<DataModel>) =>
  betterAuth({
    baseURL: siteUrl,
    database: authComponent.adapter(ctx),
    ...(allowPasswordAuth
      ? { emailAndPassword: { enabled: true, requireEmailVerification: false } }
      : {}),
    socialProviders: {
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID ?? "",
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      },
    },
    account: {
      accountLinking: { enabled: true, trustedProviders: ["google"] },
    },
    // A sign-in that fails goes back to the page it started from (the
    // client's errorCallbackURL), or here when that is no longer known.
    onAPIError: { errorURL: signInErrorURL(siteUrl) },
    user: {
      // Off: an account goes only through users.deleteAccount, which takes the
      // sign-in rows itself (lib/account.ts) and purges the notes and files.
      // Better Auth's own /delete-user, on, took the sign-in alone: the notes,
      // files and the app's row stayed for good, the count of accounts never
      // went down, and signing in again and deleting that way, over and over,
      // filled the sign-up limit for everyone.
      deleteUser: { enabled: false },
    },
    plugins: [convex({ authConfig }), ...(allowDesktopSignIn() ? [desktopSignIn()] : [])],
  });
