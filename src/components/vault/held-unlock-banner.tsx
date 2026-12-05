"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useSyncEngine } from "@/components/providers/sync-provider";
import { Button } from "@/components/ui/button";
import { db } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { type HeldUnlock, takeHeldUnlock } from "@/lib/vault/unlock-proof";

/**
 * Whether an unlock of this note is held here (vault/unlock-proof), and if
 * so whether the vault, open, has checked it and found no proof. A note
 * whose unlock is held is read only: the server has it at the unlock's
 * epoch, and what was written here under the lock's would be refused.
 */
export function useHeldUnlock(noteId: string): "none" | "held" | "checked" {
  return useLiveQuery(
    async () => {
      const row = await db().meta.get(META.heldUnlocks);
      const entry = ((row?.value ?? {}) as Record<string, HeldUnlock>)[noteId];
      if (!entry) return "none";
      return entry.checked ? "checked" : "held";
    },
    [noteId],
    "none",
  );
}

/**
 * On a locked note whose unlock elsewhere came with no proof that it was the
 * person's (vault/unlock-proof): the note stays locked here until they say
 * the unlock was theirs. Shown once the vault, open, has checked it.
 */
export function HeldUnlockBanner({ noteId, checked }: { noteId: string; checked: boolean }) {
  const engine = useSyncEngine();
  const [busy, setBusy] = useState(false);
  if (!checked) return null;

  const accept = async () => {
    const running = engine();
    if (!running) {
      toast.error("同期の準備ができていません。少し待ってから、もう一度お試しください。");
      return;
    }
    setBusy(true);
    try {
      await takeHeldUnlock(noteId, (rows) => running.takeUnlocks(rows));
      toast.success("ロックを外した状態を受け入れました");
    } catch {
      toast.error("受け入れられませんでした。もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b bg-muted/60 px-4 py-3 text-sm"
    >
      <ShieldAlert className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        このメモは、ほかの端末でロックが外されたと届きましたが、外したのがご自身か確かめられませんでした。この端末ではロックしたまま、編集できないようにしています。ご自身で外した覚えがあれば「受け入れる」を押してください。覚えがなければ、このままにしてください。
      </span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void accept()}>
        受け入れる
      </Button>
    </div>
  );
}
