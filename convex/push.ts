"use node";

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { PUSH_TRIES, againAfterMs, worthAgain } from "./lib/pushRetry";

/** How long a push service has to take a reminder. */
const SEND_TIMEOUT_MS = 10_000;

/** Where a reminder opens, tapped: the quick note's Todo (another page, where `url` says). */
const OPENS = "/quick?todo=1";

/**
 * A reminder sent to each device that asked for them, by its push service
 * (Web Push, signed with the server's VAPID key). A device its service says
 * is gone (404, 410) is taken out. Nothing is sent where no key is set.
 */
export const send = internalAction({
  args: {
    devices: v.array(
      v.object({ id: v.id("pushSubscriptions"), endpoint: v.string(), p256dh: v.string(), auth: v.string() }),
    ),
    title: v.string(),
    body: v.string(),
    tag: v.string(),
    /** Where it opens, tapped: a page of the site's (an admin's inquiry, the admin screen). */
    url: v.optional(v.string()),
    /** Which try this is: 0 the first (see lib/pushRetry). */
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    if (!publicKey || !privateKey) return;
    // Loaded only where it is used: not at all under convex-test, which runs on the edge runtime.
    const webpush = (await import("web-push")).default;
    webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? "https://memoca-app.vercel.app", publicKey, privateKey);
    const payload = JSON.stringify({ title: args.title, body: args.body, tag: args.tag, url: args.url ?? OPENS });
    const gone: Id<"pushSubscriptions">[] = [];
    const again: typeof args.devices = [];
    await Promise.all(
      args.devices.map(async (device) => {
        try {
          await webpush.sendNotification(
            { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
            payload,
            // Not shown at all if it cannot be within a day: past its time.
            // And given up on after a while: a service that never answered
            // held the send, and every device after it, as long as it liked.
            { TTL: 24 * 60 * 60, urgency: "high", timeout: SEND_TIMEOUT_MS },
          );
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) gone.push(device.id);
          else if (worthAgain(status)) again.push(device);
        }
      }),
    );
    if (gone.length > 0) await ctx.runMutation(internal.pushSubscriptions.drop, { ids: gone });
    const attempt = (args.attempt ?? 0) + 1;
    if (again.length > 0 && attempt < PUSH_TRIES) {
      await ctx.scheduler.runAfter(againAfterMs(attempt), internal.push.send, { ...args, devices: again, attempt });
    }
  },
});
