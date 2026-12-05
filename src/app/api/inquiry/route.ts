import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import type { NextRequest } from "next/server";
import { api } from "@convex/_generated/api";
import { inquirySender, senderAddress } from "@/lib/inquiry-relay";

export const dynamic = "force-dynamic";

const FAILED = { message: "送れませんでした。しばらくしてから、もう一度送ってください。" };

/**
 * お問い合わせ sent signed out (components/contact/contact-form): passed on
 * to Convex with who sent it, a keyed hash of their address (lib/inquiry-relay),
 * so each sender is held to a few an hour on their own (convex/http.ts
 * /inquiry). Until INQUIRY_RELAY_SECRET is set here and on Convex alike, or
 * should Convex not take it, sent as it was before, every signed-out sender
 * counted together.
 *
 * Only this site's own form: JSON, from this origin. A form on another site
 * cannot send JSON without asking first, which nothing here answers.
 */
export async function POST(request: NextRequest) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return Response.json(FAILED, { status: 415 });
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== request.nextUrl.origin)
    return Response.json(FAILED, { status: 403 });
  let sent: unknown;
  try {
    sent = await request.json();
  } catch {
    return Response.json(FAILED, { status: 400 });
  }
  if (sent === null || typeof sent !== "object" || Array.isArray(sent)) {
    return Response.json(FAILED, { status: 400 });
  }

  const secret = process.env.INQUIRY_RELAY_SECRET;
  const site = process.env.NEXT_PUBLIC_CONVEX_SITE_URL;
  if (secret && site) {
    const sender = await inquirySender(secret, senderAddress(request.headers));
    const relayed = await fetch(`${site}/inquiry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ ...sent, sender }),
    }).catch(() => null);
    if (relayed?.ok) return Response.json({ ok: true });
    if (relayed?.status === 400)
      return Response.json(await relayed.json().catch(() => FAILED), { status: 400 });
    // Not set up there (503), told a secret that is not its own (401), or not
    // reached: sent as before, rather than not at all.
    console.error("inquiry relay not taken", relayed?.status ?? "unreached");
  }
  try {
    await new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!).mutation(
      api.inquiries.send,
      sent as never,
    );
    return Response.json({ ok: true });
  } catch (error) {
    return error instanceof ConvexError
      ? Response.json(error.data, { status: 400 })
      : Response.json(FAILED, { status: 502 });
  }
}
