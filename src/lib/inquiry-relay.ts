/**
 * Who sent an inquiry signed out, as the site's relay tells Convex
 * (app/api/inquiry): not their address itself, a hash of it keyed with the
 * relay's secret, which cannot be turned back into the address. Convex
 * counts each one's inquiries an hour, and keeps it no longer.
 */
export async function inquirySender(secret: string, address: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address)),
  );
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The sender's address as Vercel saw it. Vercel writes these itself, over
 * whatever the request came with. Empty where there is none (on this Mac).
 */
export function senderAddress(headers: Headers): string {
  return headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
}
