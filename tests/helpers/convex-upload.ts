import type { TestConvex, TestConvexForDataModel } from "convex-test";
import { api } from "@convex/_generated/api";
import type { DataModel, Id } from "@convex/_generated/dataModel";
import type schema from "@convex/schema";

/** An account, signed in on a test deployment (`t.withIdentity(...)`). */
type Account = TestConvexForDataModel<DataModel> &
  Pick<ReturnType<TestConvex<typeof schema>["withIdentity"]>, "mutation">;

/** The SHA-256 of some bytes as hex, as a device sends it. */
export async function hexSha256(blob: Blob): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Uploads a file as a device does: asks for an address, giving the bytes'
 * hash (which binds the upload to the account), then sends them.
 */
export async function uploadAs(
  account: Account,
  content: Blob | Uint8Array | string,
): Promise<Id<"_storage">> {
  const blob =
    content instanceof Blob
      ? content
      : new Blob([typeof content === "string" ? content : new Uint8Array(content)]);
  await account.mutation(api.notes.snapshotUploadUrl, { sha256: await hexSha256(blob) });
  return account.run((ctx) => ctx.storage.store(blob));
}
