"use client";

import type { BlockNoteEditor } from "@blocknote/core";
import type { ConvexReactClient } from "convex/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { vault } from "@/lib/crypto/vault";
import type { Allowance } from "@/lib/media/attachments";
import { plainCopies, relockCopies, unconfirmedFiles } from "@/lib/media/relock-copies";
import { consentToPlainCopies } from "@/lib/vault/plain-consent";
import { useCarriedFiles } from "@/components/editor/carried-files";

/** Edits are let settle this long before the note is looked at again. */
const SETTLE_MS = 1_000;

/**
 * While a note is open, gives it its own copy of any file pasted in from
 * another note that it could not otherwise keep as it is, as soon as it
 * arrives. A locked note gets an encrypted copy of every such file: the file
 * belongs to the other note and would otherwise stay readable on the server.
 * A note that is not locked gets a plaintext copy of one kept encrypted,
 * while the vault is open: the other note's file could not be shown here
 * once it closes. Runs when the note opens, after each burst of edits, and
 * when the vault opens.
 * The copy replaces the pasted file in the document directly, so it appears
 * in place and is not an undo step.
 *
 * A plaintext copy is made only of a file someone here brought in from the
 * locked note it belongs to, or said yes to: what the note's document refers
 * to may be the server's writing (see plain-consent, carried-files). The
 * files waiting for that yes are returned, for the note to ask about. The
 * editor's root carries carried-files' NOTE_ATTRIBUTE.
 */
export function useRelockCopies({
  client,
  noteId,
  editor,
  locked,
  enabled,
  allowance,
}: {
  client: ConvexReactClient;
  noteId: string;
  editor: BlockNoteEditor;
  locked: boolean;
  /** The note can be edited. */
  enabled: boolean;
  /** The storage figures at the moment asked (sync-provider's useAllowance). */
  allowance: () => Allowance | null | undefined;
}): PlainCopyQuestion {
  const figures = useRef(allowance);
  useEffect(() => {
    figures.current = allowance;
  }, [allowance]);
  // Said once per note and way round: every edit would otherwise say it again.
  const warned = useRef(new Set<boolean>());
  const [waiting, setWaiting] = useState<WaitingFile[]>([]);
  // Asked about once while the note is open: 今はしない is not asked again.
  const [declined, setDeclined] = useState<ReadonlySet<string>>(new Set());
  const again = useRef<() => void>(() => {});
  useCarriedFiles();

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pass = locked ? relockCopies : plainCopies;
    const run = () => {
      timer = null;
      void pass(client, noteId, { allowance: figures.current() ?? null })
        .then(async (outcome) => {
          if (!alive) return;
          if (outcome.unconfirmed > 0) {
            const files = await unconfirmedFiles(noteId);
            if (alive) setWaiting(files);
          } else if (outcome.pending === 0) {
            // Pending is also what a pass under way elsewhere says: not known.
            setWaiting([]);
          }
          if (outcome.tooLarge === 0 || warned.current.has(locked)) return;
          warned.current.add(locked);
          toast.error(
            locked
              ? "ほかのメモからコピーした画像を、このメモ用に暗号化する容量が足りません。不要なファイルを削除してください。"
              : "ロックしたメモからコピーした画像を、このメモに保存する容量が足りません。不要なファイルを削除してください。",
          );
        })
        .catch(() => {});
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, SETTLE_MS);
    };
    again.current = run;
    run();
    const unsubscribe = editor.onChange(schedule);
    // Nothing can be copied with the vault closed: tried again once it opens.
    // Nor is a name only the vault can read left on screen.
    const unwatch = vault.subscribe((unlocked) => {
      if (unlocked) schedule();
      else setWaiting([]);
    });
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      unwatch();
      again.current = () => {};
    };
  }, [client, noteId, editor, enabled, locked]);

  const shown = useMemo(
    () => waiting.filter((file) => !declined.has(file.attachmentId)),
    [waiting, declined],
  );
  const allow = useCallback(async () => {
    const ids = shown.map((file) => file.attachmentId);
    setWaiting([]);
    await consentToPlainCopies(noteId, ids).catch(() => {});
    again.current();
  }, [noteId, shown]);
  const decline = useCallback(() => {
    setDeclined((had) => new Set([...had, ...shown.map((file) => file.attachmentId)]));
  }, [shown]);
  return { files: shown, locked, allow, decline };
}

/** A file a note is waiting to be told it may have a plaintext copy of. */
export type WaitingFile = { attachmentId: string; name: string };

/** What a note asks about copies of its own, and the answers. */
export type PlainCopyQuestion = {
  files: WaitingFile[];
  /** The note is locked: the copy would be encrypted, not plaintext. */
  locked: boolean;
  allow: () => Promise<void>;
  decline: () => void;
};
