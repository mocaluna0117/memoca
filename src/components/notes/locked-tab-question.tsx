"use client";

import { useConvex } from "convex/react";
import { useLiveQuery } from "dexie-react-hooks";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type * as Y from "yjs";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { db } from "@/lib/db";
import { useNote } from "@/lib/hooks/data";
import { useNoteTitle, useVaultUnlocked } from "@/lib/hooks/use-decrypted";
import {
  type TabAnswer,
  type TabQuestion,
  discardLockedTab,
  moveLockedTab,
  tabQuestion,
} from "@/lib/quick/locked-tabs";
import { onSavedChange, readSaved } from "@/lib/quick/tabs";
import { requestVault } from "@/lib/store/vault-gate";

/**
 * Whether the quick note asks about this tab (lib/quick/locked-tabs
 * tabQuestion): looked at as it is shown, as the note it was saved to is
 * locked, and as changes from elsewhere come in; not at each key typed
 * here, which this device's own repair adds by itself.
 */
export function useTabQuestion(
  tabId: string,
  doc: Y.Doc | null,
): [question: TabQuestion | null, askAgain: () => void] {
  const [savedTo, setSavedTo] = useState<string | null>(null);
  useEffect(() => {
    if (!doc) return;
    const read = () => setSavedTo(readSaved(doc)?.noteId ?? null);
    read();
    return onSavedChange(doc, read);
  }, [doc]);
  const lock = useLiveQuery(
    async () => {
      if (!savedTo) return null;
      const note = await db().notes.get(savedTo);
      return note ? `${note.locked}:${note.keyEpoch}:${note.purged}` : null;
    },
    [savedTo],
    null,
  );
  // Changes that came from elsewhere, counted.
  const [arrived, setArrived] = useState(0);
  useEffect(() => {
    if (!doc) return;
    const onUpdate = (
      _update: Uint8Array,
      _origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ) => {
      if (!transaction.local) setArrived((count) => count + 1);
    };
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }, [doc]);
  // Asked again: what is shown changed after all.
  const [again, setAgain] = useState(0);
  const [question, setQuestion] = useState<TabQuestion | null>(null);
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    void tabQuestion(tabId, doc)
      .then((next) => {
        if (!cancelled) setQuestion(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [doc, tabId, savedTo, lock, arrived, again]);
  // Only this tab's: for a moment after a switch, the last one's is still held.
  return [doc && question?.tabId === tabId ? question : null, () => setAgain((count) => count + 1)];
}

/**
 * Above a tab asked about: its note is locked, and what was written in it
 * since it was saved is kept unencrypted. The tab, shown under this and not
 * written in meanwhile, goes at the end of the locked note, named here as
 * the vault reads it, or is thrown away: as the person says, having seen it.
 */
export function LockedTabQuestion({
  question,
  onChanged,
}: {
  question: TabQuestion;
  /** The tab changed since it was shown: asked about again. */
  onChanged: () => void;
}) {
  const client = useConvex();
  const note = useNote(question.noteId);
  const title = useNoteTitle(note);
  const unlocked = useVaultUnlocked();
  const [busy, setBusy] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  const answered = (answer: TabAnswer, done: string) => {
    if (answer === "done") toast.success(done);
    else if (answer === "changed") {
      toast("タブの中身が変わりました。もう一度確かめてください。");
      onChanged();
    } else if (answer === "vaultClosed")
      toast.error("金庫が閉じています。金庫を開いてから、もう一度お試しください。");
    else toast("画像の準備が終わっていません。少し待ってから、もう一度お試しください。");
  };

  const run = async (act: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await act();
    } catch {
      toast.error("できませんでした。もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };

  const open = () =>
    run(async () => {
      await requestVault({ kind: "open", from: "general" }, { gesture: true });
    });
  const move = () =>
    run(async () =>
      answered(
        await moveLockedTab(client, question),
        "ロックしたメモの最後に移して、タブを閉じました",
      ),
    );
  const discard = () =>
    run(async () => {
      setDiscarding(false);
      answered(await discardLockedTab(client, question), "タブを捨てました");
    });

  return (
    <div role="alert" className="space-y-2 border-b bg-muted/60 px-4 py-3 text-sm">
      <p className="flex items-start gap-2">
        <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1">
          このタブの保存先のメモ「{title}
          」はロックされています。保存したあとに書き足された分が、このタブに暗号化されないまま残っています（ほかの端末で書き足したものかもしれません）。下の中身を確かめて、ロックしたメモの最後に移すか、捨ててください。それまで、このタブは編集できません。
        </span>
      </p>
      <div className="flex flex-wrap gap-2 pl-6">
        {unlocked ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void move()}>
            ロックしたメモの最後に移す
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void open()}>
            金庫を開いて保存先を確かめる
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDiscarding(true)}>
          捨てる
        </Button>
      </div>
      <AlertDialog open={discarding} onOpenChange={(next) => !next && setDiscarding(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>このタブを捨てますか？</AlertDialogTitle>
            <AlertDialogDescription>
              タブの中身は消え、元に戻せません。ロックしたメモはそのままです。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>やめる</AlertDialogCancel>
            <Button variant="destructive" onClick={() => void discard()}>
              捨てる
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
