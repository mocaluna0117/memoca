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
 * Where a sender is, as counted: an IPv4 address as it is, an IPv6 one by
 * its first 64 bits. One connection is given a whole /64, so counted by
 * each address, one sender could be as many as they liked.
 */
export function senderPlace(address: string): string {
  const ip = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .split("%")[0]!;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const front = head ? head.split(":") : [];
  const back = ip.includes("::") && tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back]
    : front;
  const prefix = groups.slice(0, 4).map((group) => (parseInt(group, 16) || 0).toString(16));
  while (prefix.length < 4) prefix.push("0");
  return `${prefix.join(":")}::/64`;
}

/**
 * Where the sender is (senderPlace) as Vercel saw it. Vercel writes these
 * itself, over whatever the request came with. Empty where there is none
 * (on this Mac).
 */
export function senderAddress(headers: Headers): string {
  const address =
    headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return address ? senderPlace(address) : "";
}
