import { HOUR, RateLimiter } from "@convex-dev/rate-limiter";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { type MutationCtx, internalMutation, mutation, query } from "./_generated/server";
import { MAX_EMAIL_LENGTH, MAX_INQUIRY_LENGTH, inquiryFromValidator } from "./lib/inquiry";
import { isAdmin, requireAdmin } from "./lib/admin";
import { getUser } from "./lib/user";

/**
 * An address, as far as can be told without writing to it: letters, digits
 * and . _ + - before the @, a domain after. Nothing a mailto: link reads as
 * more than the address (? & = % and the like): an admin answers with one.
 */
const ADDRESS = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/** Where an admin's push opens: the admin screen, where the inquiries are. */
const OPENS = "/app/admin";

const limits = new RateLimiter(components.rateLimiter, {
  // Someone signed in: three in a row, then about one every ten minutes.
  inquiry: { kind: "token bucket", rate: 6, period: HOUR, capacity: 3 },
  // From the front page, signed out, everyone together: what a script could
  // send there has a ceiling, and buries no more than an hour's worth. Only
  // for a page from before the relay (below), or while it is not set up.
  anonymousInquiry: { kind: "fixed window", rate: 20, period: HOUR },
  // Signed out, through the site's relay (http.ts /inquiry): each sender (a
  // keyed hash of their address, made by the site) a few an hour, and all of
  // them together a ceiling well above what people send.
  relayedInquiry: { kind: "fixed window", rate: 5, period: HOUR },
  relayedInquiries: { kind: "fixed window", rate: 200, period: HOUR },
});

const sentV = {
  body: v.string(),
  /** Where to answer someone signed out; an account's own address otherwise. */
  email: v.optional(v.string()),
  from: inquiryFromValidator,
  userAgent: v.string(),
  build: v.string(),
  website: v.optional(v.string()),
};

type Sent = {
  body: string;
  email?: string;
  from: Doc<"inquiries">["from"];
  userAgent: string;
  build: string;
  website?: string;
};

const RATE_LIMITED = () =>
  new ConvexError({
    code: "RATE_LIMITED",
    message: "続けて送られています。しばらくしてから、もう一度送ってください。",
  });

/**
 * What every inquiry is held to before it is kept: some text, not too much,
 * an address to answer at when signed out. Its body trimmed, and the address
 * answered at; null for a bot's (the hidden field filled in), kept nowhere.
 */
function checked(args: Sent, user: Doc<"users"> | null): { body: string; email: string } | null {
  const body = args.body.trim();
  if (!body) {
    throw new ConvexError({ code: "EMPTY", message: "お問い合わせの内容を入力してください。" });
  }
  if (body.length > MAX_INQUIRY_LENGTH) {
    throw new ConvexError({
      code: "TOO_LONG",
      message: `お問い合わせは ${MAX_INQUIRY_LENGTH} 文字までです。`,
    });
  }
  const email = user ? user.email : (args.email ?? "").trim();
  if (!user && (email.length > MAX_EMAIL_LENGTH || !ADDRESS.test(email))) {
    throw new ConvexError({ code: "BAD_EMAIL", message: "返信先のメールアドレスを確かめてください。" });
  }
  if (args.website) return null;
  return { body, email };
}

/** Keeps an inquiry that passed, and tells the admins. */
async function keep(
  ctx: MutationCtx,
  args: Sent,
  user: Doc<"users"> | null,
  { body, email }: { body: string; email: string },
): Promise<void> {
  const inquiryId = await ctx.db.insert("inquiries", {
    userId: user?._id ?? null,
    email,
    body,
    from: args.from,
    userAgent: args.userAgent.slice(0, 300),
    build: args.build.slice(0, 64),
    createdAt: Date.now(),
    readAt: null,
  });
  await ctx.scheduler.runAfter(0, internal.inquiries.tellAdmins, { inquiryId });
}

/**
 * An inquiry sent from お問い合わせ: kept for the admins, who are told by a
 * push. Someone signed in is answered at their account's address; someone
 * signed out (the front page) gives one. A field no person sees (`website`)
 * filled in is a bot's: taken as sent, and kept nowhere.
 */
export const send = mutation({
  args: sentV,
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await getUser(ctx);
    const passed = checked(args, user);
    if (!passed) return null;
    const allowed = user
      ? await limits.limit(ctx, "inquiry", { key: user._id })
      : await limits.limit(ctx, "anonymousInquiry");
    if (!allowed.ok) throw RATE_LIMITED();
    await keep(ctx, args, user, passed);
    return null;
  },
});

/**
 * An inquiry sent signed out, through the site's relay (http.ts /inquiry),
 * with who sent it as the site tells: a keyed hash of their address. Each
 * sender is held to a few an hour, so a script sending from one place no
 * longer fills the hour for everyone else.
 */
export const sendRelayed = internalMutation({
  args: { ...sentV, sender: v.string() },
  returns: v.null(),
  handler: async (ctx, { sender, ...args }) => {
    const passed = checked(args, null);
    if (!passed) return null;
    const mine = await limits.limit(ctx, "relayedInquiry", { key: sender.slice(0, 128) });
    if (!mine.ok) throw RATE_LIMITED();
    const all = await limits.limit(ctx, "relayedInquiries");
    if (!all.ok) throw RATE_LIMITED();
    await keep(ctx, args, null, passed);
    return null;
  },
});

/**
 * An inquiry come: a push to every device of each admin's that takes the
 * Todo's reminders, opening the admin screen. Nothing where none does.
 */
export const tellAdmins = internalMutation({
  args: { inquiryId: v.id("inquiries") },
  returns: v.null(),
  handler: async (ctx, { inquiryId }) => {
    const inquiry = await ctx.db.get(inquiryId);
    if (!inquiry) return null;
    // As few accounts as the service takes (appConfig.maxUsers): read whole.
    const admins: Doc<"users">[] = [];
    for (const user of await ctx.db.query("users").take(1000)) {
      if (await isAdmin(ctx, user)) admins.push(user);
    }
    const devices: Doc<"pushSubscriptions">[] = [];
    for (const admin of admins) {
      devices.push(
        ...(await ctx.db
          .query("pushSubscriptions")
          .withIndex("by_user", (q) => q.eq("userId", admin._id))
          .take(20)),
      );
    }
    if (devices.length === 0) return null;
    const line = inquiry.body.replace(/\s+/g, " ");
    await ctx.scheduler.runAfter(0, internal.push.send, {
      devices: devices.map(({ _id, endpoint, p256dh, auth }) => ({ id: _id, endpoint, p256dh, auth })),
      title: "お問い合わせが届きました",
      body: line.length > 100 ? `${line.slice(0, 100)}…` : line,
      tag: `inquiry-${inquiryId}`,
      url: OPENS,
    });
    return null;
  },
});

const inquiryRow = v.object({
  id: v.id("inquiries"),
  email: v.string(),
  body: v.string(),
  from: inquiryFromValidator,
  userAgent: v.string(),
  build: v.string(),
  createdAt: v.number(),
  readAt: v.union(v.number(), v.null()),
  /** Sent signed in: the address is the account's own. */
  signedIn: v.boolean(),
});

/** The latest inquiries, newest first: for the admin screen. */
export const list = query({
  args: {},
  returns: v.array(inquiryRow),
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const rows = await ctx.db.query("inquiries").order("desc").take(100);
    return rows.map((row) => ({
      id: row._id,
      email: row.email,
      body: row.body,
      from: row.from,
      userAgent: row.userAgent,
      build: row.build,
      createdAt: row.createdAt,
      readAt: row.readAt,
      signedIn: row.userId !== null,
    }));
  },
});

/** How many inquiries no admin has read (up to 100): for the sidebar's mark. None for anyone else. */
export const unreadCount = query({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const user = await getUser(ctx);
    if (!user || !(await isAdmin(ctx, user))) return 0;
    const unread = await ctx.db
      .query("inquiries")
      .withIndex("by_readAt", (q) => q.eq("readAt", null))
      .take(100);
    return unread.length;
  },
});

/** An inquiry marked read, or unread again. */
export const setRead = mutation({
  args: { id: v.id("inquiries"), read: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, read }) => {
    await requireAdmin(ctx);
    if (!(await ctx.db.get(id))) return null;
    await ctx.db.patch(id, { readAt: read ? Date.now() : null });
    return null;
  },
});

/** An inquiry taken away for good (one a bot sent, say). */
export const remove = mutation({
  args: { id: v.id("inquiries") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    await requireAdmin(ctx);
    if (await ctx.db.get(id)) await ctx.db.delete(id);
    return null;
  },
});
