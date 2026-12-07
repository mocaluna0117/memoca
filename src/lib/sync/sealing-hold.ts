/**
 * A note this device is locking (vault/actions), from the moment the version
 * the lock seals is read from storage until the lock is written here.
 *
 * What the server sends for the note meanwhile is stored as ever, and kept
 * out of every document open on this device, in every window: once the lock
 * is through, what is not in the sealed version is no part of the note
 * (docs hydrate), and anything typed next to it in an open document would
 * then be saved after something storage does not have, never to be read
 * again. None of it is read into a document opened meanwhile, no open one
 * is read again from storage, the note's edits typed meanwhile wait to be
 * sent, and the note is not compacted. Once the lock is through, those edits
 * go sealed under the new key: the engine sends no unsealed edit of a note
 * locked here (its drain), and seals them first. The lock reads the note
 * again once it lets go, through or not.
 *
 * A window that closes lets go of it with the window: held with the browser's
 * Web Locks, which every window of the app sees.
 */

const PREFIX = "memoca-sealing:";

/** Held in this window: note → how far its sealed version reaches, and how many hold it. */
const here = new Map<string, { since: number; count: number }>();

function webLocks(): LockManager | undefined {
  return typeof navigator !== "undefined" ? navigator.locks : undefined;
}

/**
 * Runs `run` with the note held, `since` being the last of the server's
 * updates the version sealed holds.
 */
export async function holdWhileSealing<T>(
  noteId: string,
  since: number,
  run: () => Promise<T>,
): Promise<T> {
  const mine = here.get(noteId);
  here.set(noteId, { since: Math.min(mine?.since ?? since, since), count: (mine?.count ?? 0) + 1 });
  try {
    const locks = webLocks();
    if (!locks?.request) return await run();
    // Shared: two windows locking the same note do not wait on each other.
    return await locks.request(`${PREFIX}${noteId}:${since}`, { mode: "shared" }, () => run());
  } finally {
    const now = here.get(noteId);
    if (now && now.count > 1) here.set(noteId, { ...now, count: now.count - 1 });
    else here.delete(noteId);
  }
}

/** The notes held on this device, in any window: note → how far its sealed version reaches. */
export async function sealingNotes(): Promise<Map<string, number>> {
  const held = new Map([...here].map(([noteId, { since }]) => [noteId, since]));
  const locks = webLocks();
  if (!locks?.query) return held;
  const state = await locks.query().catch(() => undefined);
  for (const lock of state?.held ?? []) {
    if (!lock.name?.startsWith(PREFIX)) continue;
    const rest = lock.name.slice(PREFIX.length);
    const at = rest.lastIndexOf(":");
    const since = Number(rest.slice(at + 1));
    if (at <= 0 || !Number.isFinite(since)) continue;
    const noteId = rest.slice(0, at);
    held.set(noteId, Math.min(held.get(noteId) ?? since, since));
  }
  return held;
}

/** How far the version sealed of a note held on this device reaches; undefined for one not held. */
export async function sealingSince(noteId: string): Promise<number | undefined> {
  return (await sealingNotes()).get(noteId);
}

/**
 * Waits while a note is held on this device (see {@link holdWhileSealing}),
 * for `most` ms at most: what is written in it next is then written for the
 * note as the lock leaves it.
 */
export async function untilSealed(noteId: string, most = 60_000): Promise<void> {
  const until = Date.now() + most;
  while ((await sealingSince(noteId)) !== undefined && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
