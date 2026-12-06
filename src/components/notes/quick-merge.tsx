"use client";

import { useEffect, useState } from "react";
import { type QuickTab, tabName } from "@/components/notes/quick-tabs";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { t } from "@/lib/i18n/ja";
import { useQuickLimit } from "@/lib/quick/limits";
import {
  type MergeIntoRefusal,
  type MergeRefusal,
  cannotMerge,
  cannotMergeInto,
} from "@/lib/quick/merge";
import { wholeBody } from "@/lib/quick/todo";
import type { SyncEngine } from "@/lib/sync/engine";

/**
 * How often the tabs that cannot be chosen are looked at again while the
 * dialog is open: one written in a moment ago becomes one that can. Those
 * that can are looked at once (each look reads a tab's body); a press of
 * まとめる looks at them all again (mergeTabs).
 */
const LOOK_AGAIN_MS = 2_000;

/**
 * このタブにまとめる: the other tabs, in the order the strip has them, each
 * to be chosen, or said why it cannot be now (lib/quick/merge). None chosen
 * at first. What is chosen goes at the end of the tab shown, which says how
 * many images it would hold, past the most it takes.
 */
export function MergeTabsDialog({
  open,
  into,
  others,
  engine,
  onCancel,
  onMerge,
}: {
  open: boolean;
  /** The tab shown, which the others go into. */
  into: QuickTab;
  /** The other tabs, the Todo's left out, in the strip's order. */
  others: QuickTab[];
  engine: () => SyncEngine | null;
  onCancel: () => void;
  /** The tabs chosen, in the strip's order: done (the dialog closed by the caller), or not. */
  onMerge: (ids: string[]) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [why, setWhy] = useState<ReadonlyMap<string, MergeRefusal | null>>(new Map());
  const [intoWhy, setIntoWhy] = useState<MergeIntoRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const most = useQuickLimit("images");
  const ids = others.map((tab) => tab.id).join(" ");

  // Opened: none chosen; each tab fetched whole, and what may be chosen
  // looked at, and again a moment later, while it is open.
  useEffect(() => {
    if (!open) return;
    setChosen(new Set());
    let current = true;
    const list = ids === "" ? [] : ids.split(" ");
    for (const id of list) void wholeBody(id, engine).catch(() => undefined);
    const seen = new Map<string, MergeRefusal | null>();
    const look = async () => {
      const due = list.filter((id) => !seen.has(id) || seen.get(id) !== null);
      const [target, ...reasons] = await Promise.all([
        cannotMergeInto(into.id),
        ...due.map((id) => cannotMerge(id).catch((): MergeRefusal => "incomplete")),
      ]);
      if (!current) return;
      setIntoWhy(target ?? null);
      due.forEach((id, at) => seen.set(id, reasons[at] ?? null));
      setWhy(new Map(seen));
    };
    void look();
    const timer = setInterval(() => void look(), LOOK_AGAIN_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open, into.id, ids, engine]);

  const toggle = (id: string, on: boolean) =>
    setChosen((before) => {
      const next = new Set(before);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const order = others.map((tab) => tab.id).filter((id) => chosen.has(id));
  const images =
    into.images +
    others.filter((tab) => chosen.has(tab.id)).reduce((sum, tab) => sum + tab.images, 0);

  const merge = async () => {
    if (busy || order.length === 0) return;
    setBusy(true);
    try {
      await onMerge(order);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.quick.mergeTitle}</DialogTitle>
          <DialogDescription>{t.quick.mergeBody(tabName(into))}</DialogDescription>
        </DialogHeader>
        {intoWhy === "locked" ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {t.quick.mergeIntoLocked}
          </p>
        ) : others.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.quick.mergeNone}</p>
        ) : (
          <ul className="max-h-64 space-y-1 overflow-y-auto" aria-label={t.quick.tabs}>
            {others.map((tab) => {
              const reason = why.get(tab.id);
              // Not looked at yet, or cannot be now: not to be chosen.
              const can = why.has(tab.id) && reason === null;
              return (
                <li key={tab.id}>
                  <label
                    className={
                      can
                        ? "flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
                        : "flex items-start gap-2 rounded-md px-2 py-1.5 opacity-60"
                    }
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0"
                      checked={chosen.has(tab.id)}
                      disabled={!can || busy}
                      onChange={(event) => toggle(tab.id, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{tabName(tab)}</span>
                      {tab.images > 0 && tab.text.trim() !== "" ? (
                        <span className="block text-xs text-muted-foreground">
                          {t.quick.tabImages(tab.images)}
                        </span>
                      ) : null}
                      {reason ? (
                        <span className="block text-xs text-muted-foreground">
                          {t.quick.mergeWhy[reason]}
                        </span>
                      ) : null}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {images > most && order.length > 0 ? (
          <p className="text-xs text-muted-foreground">{t.quick.mergeOverImages(images, most)}</p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            {t.quick.mergeCancel}
          </Button>
          <Button
            disabled={busy || order.length === 0 || intoWhy !== null}
            onClick={() => void merge()}
          >
            {t.quick.mergeConfirm(order.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
