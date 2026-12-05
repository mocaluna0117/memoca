import { sha256Hex } from "@/lib/bytes";
import { getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";

/**
 * A quick note's tab as it was last written in on this device: what its body
 * said (a hash of its quickKey), and the note it had been saved to then, as
 * this device showed it. Kept here only, never synced.
 *
 * A tab is a note like any other, its document the server's to write: what
 * it holds, and the note it says it was saved to. What is written in it is
 * added to a locked note by this device, sealed, as the person's own (see
 * locked-tabs): only as it was left here, into the note it was saved to then.
 */
type Written = { key: string; savedTo: string | null };

const hashOf = (key: string) => sha256Hex(new TextEncoder().encode(key));

const all = () => getMeta<Record<string, Written>>(META.quickWrittenHere, {});

/** Keeps a tab as it has just been written in here: its body (quickKey), and the note it was saved to. */
export async function rememberWrittenHere(
  tabId: string,
  key: string,
  savedTo: string | null,
): Promise<void> {
  const written = { key: await hashOf(key), savedTo };
  await setMeta(META.quickWrittenHere, { ...(await all()), [tabId]: written });
}

/** Whether a tab is as it was last written in here, saved to the same note then. */
export async function leftSoHere(tabId: string, key: string, savedTo: string): Promise<boolean> {
  const written = (await all())[tabId];
  return (
    written !== undefined && written.savedTo === savedTo && written.key === (await hashOf(key))
  );
}

/** Forgets a tab that has gone. */
export async function forgetWrittenHere(tabId: string): Promise<void> {
  const written = await all();
  if (!(tabId in written)) return;
  const { [tabId]: _gone, ...rest } = written;
  await setMeta(META.quickWrittenHere, rest);
}
