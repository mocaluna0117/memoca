/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as attachments from "../attachments.js";
import type * as auth from "../auth.js";
import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as inquiries from "../inquiries.js";
import type * as lib_account from "../lib/account.js";
import type * as lib_admin from "../lib/admin.js";
import type * as lib_budget from "../lib/budget.js";
import type * as lib_constants from "../lib/constants.js";
import type * as lib_desktopSignIn from "../lib/desktopSignIn.js";
import type * as lib_files from "../lib/files.js";
import type * as lib_folders from "../lib/folders.js";
import type * as lib_hlc from "../lib/hlc.js";
import type * as lib_inquiry from "../lib/inquiry.js";
import type * as lib_limits from "../lib/limits.js";
import type * as lib_ops from "../lib/ops.js";
import type * as lib_pushRetry from "../lib/pushRetry.js";
import type * as lib_quota from "../lib/quota.js";
import type * as lib_rateLimits from "../lib/rateLimits.js";
import type * as lib_refs from "../lib/refs.js";
import type * as lib_seq from "../lib/seq.js";
import type * as lib_signInErrors from "../lib/signInErrors.js";
import type * as lib_snapshots from "../lib/snapshots.js";
import type * as lib_style from "../lib/style.js";
import type * as lib_user from "../lib/user.js";
import type * as lib_versions from "../lib/versions.js";
import type * as notes from "../notes.js";
import type * as push from "../push.js";
import type * as pushSubscriptions from "../pushSubscriptions.js";
import type * as reminders from "../reminders.js";
import type * as sync from "../sync.js";
import type * as testData from "../testData.js";
import type * as trash from "../trash.js";
import type * as usage from "../usage.js";
import type * as users from "../users.js";
import type * as vault from "../vault.js";
import type * as versions from "../versions.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  attachments: typeof attachments;
  auth: typeof auth;
  crons: typeof crons;
  http: typeof http;
  inquiries: typeof inquiries;
  "lib/account": typeof lib_account;
  "lib/admin": typeof lib_admin;
  "lib/budget": typeof lib_budget;
  "lib/constants": typeof lib_constants;
  "lib/desktopSignIn": typeof lib_desktopSignIn;
  "lib/files": typeof lib_files;
  "lib/folders": typeof lib_folders;
  "lib/hlc": typeof lib_hlc;
  "lib/inquiry": typeof lib_inquiry;
  "lib/limits": typeof lib_limits;
  "lib/ops": typeof lib_ops;
  "lib/pushRetry": typeof lib_pushRetry;
  "lib/quota": typeof lib_quota;
  "lib/rateLimits": typeof lib_rateLimits;
  "lib/refs": typeof lib_refs;
  "lib/seq": typeof lib_seq;
  "lib/signInErrors": typeof lib_signInErrors;
  "lib/snapshots": typeof lib_snapshots;
  "lib/style": typeof lib_style;
  "lib/user": typeof lib_user;
  "lib/versions": typeof lib_versions;
  notes: typeof notes;
  push: typeof push;
  pushSubscriptions: typeof pushSubscriptions;
  reminders: typeof reminders;
  sync: typeof sync;
  testData: typeof testData;
  trash: typeof trash;
  usage: typeof usage;
  users: typeof users;
  vault: typeof vault;
  versions: typeof versions;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
