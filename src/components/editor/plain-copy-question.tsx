"use client";

import { FileLock2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PlainCopyQuestion } from "@/components/editor/use-relock-copies";

/** Named in full up to this many; the rest counted. */
const NAMED = 3;

/**
 * Asks before giving a note its own copy of a file another locked note keeps
 * encrypted that nobody on this device put in it (see lib/vault/plain-consent):
 * plaintext in a note that is not locked, encrypted in a locked one. The note
 * may have been made to show it by whoever can write to the server, to have
 * it decrypted.
 */
export function PlainCopyQuestionBar({ question }: { question: PlainCopyQuestion }) {
  const { files, locked, allow, decline } = question;
  if (files.length === 0) return null;
  const names = files.slice(0, NAMED).map((file) => `「${file.name}」`);
  const more = files.length > NAMED ? `ほか ${files.length - NAMED} 件` : "";
  return (
    <div
      role="status"
      className="bg-muted/60 mb-2 flex flex-wrap items-center gap-3 rounded-md border px-4 py-3 text-sm"
    >
      <FileLock2 className="text-muted-foreground size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        {locked ? "別の" : ""}ロックしたメモのファイル {names.join("、")}
        {more} が、このメモに表示されています。
        {locked
          ? "このメモ用に暗号化したコピーを保存しますか？このメモのロックを外すと、コピーも暗号化されなくなります。"
          : "金庫を閉じても見られるよう、このメモに暗号化しないコピーを保存しますか？"}
        自分で貼った覚えがなければ、保存しないでください。
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="ghost" onClick={decline}>
          今はしない
        </Button>
        <Button size="sm" variant="outline" onClick={() => void allow()}>
          コピーを保存
        </Button>
      </div>
    </div>
  );
}
