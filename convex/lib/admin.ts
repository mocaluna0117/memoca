import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { authComponent } from "../auth";
import { type AnyCtx, isAdminEmail, requireUser } from "./user";

/**
 * Whether this account is the operator's: its address named in ADMIN_EMAILS
 * now, and that address one its sign-in has verified (Google's are).
 *
 * Nothing stored decides it. The role written at sign-up once counted on its
 * own, so an address taken out of ADMIN_EMAILS (the service handed over) kept
 * its admin screen for good, and the new operator could not even remove it.
 * And the address alone is not enough: where password sign-up is on (a test
 * deployment), anyone could register the operator's address unverified.
 *
 * Kept out of lib/user so that only the few functions that need it load the
 * auth component.
 */
export async function isAdmin(ctx: AnyCtx, user: Doc<"users">): Promise<boolean> {
  if (!isAdminEmail(user.email)) return false;
  const authUser = await authComponent.getAnyUserById(ctx, user.authId);
  return authUser?.emailVerified === true && isAdminEmail(authUser.email);
}

export async function requireAdmin(ctx: AnyCtx): Promise<Doc<"users">> {
  const user = await requireUser(ctx);
  if (!(await isAdmin(ctx, user))) {
    throw new ConvexError({ code: "FORBIDDEN", message: "管理者のみ実行できます。" });
  }
  return user;
}
