import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

/** Release quota held by uploads that never finished. */
crons.interval(
  "release abandoned uploads",
  { hours: 1 },
  internal.attachments.reapReservations,
);

/** Delete uploads no write took, once none can any more. */
crons.interval(
  "delete unclaimed uploads",
  { hours: 1 },
  internal.attachments.sweepUnclaimedUploads,
  {},
);

/** Delete trashed items past their owner's retention window. */
crons.cron("purge expired trash", "15 18 * * *", internal.trash.purgeExpired);

/** Delete files no note has used for 30 days. */
crons.cron(
  "sweep unreferenced attachments",
  "45 18 * * *",
  internal.attachments.sweepUnreferenced,
  {},
);

/** Let go of notes' versions past 30 days. */
crons.cron("expire note versions", "0 19 * * *", internal.versions.expire, {});

/** Drop tombstones older than any plausible offline client. */
crons.cron("drop old tombstones", "30 19 * * 0", internal.trash.dropOldTombstones);

/** Ground-truth pass over stored files, catching anything the above missed. */
crons.cron(
  "reconcile file storage",
  "0 20 * * 0",
  internal.attachments.reconcileStorage,
  {},
);

export default crons;
