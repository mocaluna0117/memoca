import { httpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { authComponent, createAuth } from "./auth";

const http = httpRouter();

authComponent.registerRoutes(http, createAuth);

/** Whether two strings are the same, taking as long whatever their first difference. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let differ = 0;
  for (let index = 0; index < a.length; index += 1)
    differ |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return differ === 0;
}

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * An inquiry sent signed out, relayed by the site (src/app/api/inquiry),
 * which says who sent it: a keyed hash of their address, so each sender is
 * counted on their own (inquiries.sendRelayed). Only the site, which knows
 * INQUIRY_RELAY_SECRET, may say so. Not set up (no secret here), it says so,
 * and the site sends the inquiry the way it did before.
 */
http.route({
  path: "/inquiry",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = process.env.INQUIRY_RELAY_SECRET;
    if (!secret) return answer(503, { code: "RELAY_UNCONFIGURED" });
    const given = request.headers.get("Authorization") ?? "";
    if (!same(given, `Bearer ${secret}`)) return answer(401, { code: "UNAUTHORIZED" });
    let sent: Record<string, unknown>;
    try {
      sent = (await request.json()) as Record<string, unknown>;
    } catch {
      return answer(400, { code: "BAD_REQUEST" });
    }
    try {
      await ctx.runMutation(internal.inquiries.sendRelayed, sent as never);
      return answer(200, { ok: true });
    } catch (error) {
      if (error instanceof ConvexError) return answer(400, error.data);
      // Not what an inquiry is made of (the validator's): nothing kept.
      return answer(400, { code: "BAD_REQUEST" });
    }
  }),
});

export default http;
