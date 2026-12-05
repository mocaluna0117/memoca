"use client";

import { Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Shown in full up to this many characters; the rest cut. */
const SHOWN = 400;

/**
 * Asks before what came in the address (a share, a shortcut, a link) goes
 * into the quick note: any site can send someone to such an address, and the
 * quick note is the account's, on every device.
 */
export function ShareQuestion({
  text,
  onAdd,
  onLeave,
}: {
  text: string;
  onAdd: () => void;
  onLeave: () => void;
}) {
  const shown = text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 py-10">
      <div className="w-full max-w-md space-y-4" role="dialog" aria-labelledby="share-question-title">
        <div className="flex items-center gap-2">
          <Share2 className="text-muted-foreground size-5 shrink-0" aria-hidden />
          <h1 id="share-question-title" className="text-base font-semibold">
            送られてきた内容をクイックメモに追加しますか？
          </h1>
        </div>
        <p className="text-muted-foreground text-sm leading-relaxed">
          ほかのアプリやサイトから送られてきました。心当たりがなければ、追加しないでください。
        </p>
        <p className="bg-muted/60 max-h-60 overflow-y-auto rounded-md border px-3 py-2 text-sm break-words whitespace-pre-wrap">
          {shown}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onLeave}>
            追加しない
          </Button>
          <Button autoFocus onClick={onAdd}>
            クイックメモに追加
          </Button>
        </div>
      </div>
    </main>
  );
}
