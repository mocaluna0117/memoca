"use client";

import { useMutation, useQuery } from "convex/react";
import { Mail } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { CONTACT_FROM_LABEL } from "@/lib/contact";
import { cn } from "@/lib/utils";

/** When it came, as the admin reads it: the date and time on this device's clock. */
const when = (at: number) =>
  new Date(at).toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * The admin screen's お問い合わせ: what people sent, newest first, the unread
 * marked. Each answered by mail (its address opens the mail app), marked
 * read (or unread again), or taken away.
 */
/**
 * A mailto: link answering an inquiry: the address's two halves each
 * written as plain text, so nothing in it (an older inquiry's ? or &) is
 * read as more of the mail than its address.
 */
export function replyLink(address: string): string {
  const at = address.lastIndexOf("@");
  const to =
    at < 0
      ? encodeURIComponent(address)
      : `${encodeURIComponent(address.slice(0, at))}@${encodeURIComponent(address.slice(at + 1))}`;
  return `mailto:${to}?subject=${encodeURIComponent("Memoca へのお問い合わせについて")}`;
}

export function AdminInquiries() {
  const rows = useQuery(api.inquiries.list);
  const setRead = useMutation(api.inquiries.setRead);
  const remove = useMutation(api.inquiries.remove);
  const [removing, setRemoving] = useState<Id<"inquiries"> | null>(null);

  if (rows === undefined) return null;
  const unread = rows.filter((row) => row.readAt === null).length;

  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">お問い合わせ{unread > 0 ? `（未読 ${unread} 件）` : ""}</h2>
        <p className="text-xs text-muted-foreground">
          届くと、管理者が Todo のリマインダー通知をオンにしている端末に通知が届きます。
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">まだ届いていません。</p>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => {
            const fresh = row.readAt === null;
            return (
              <li
                key={row.id}
                className={cn("space-y-2 rounded-md border px-4 py-3", fresh && "border-primary/50 bg-primary/5")}
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {fresh ? <span className="font-semibold text-primary">未読</span> : null}
                  <time dateTime={new Date(row.createdAt).toISOString()}>{when(row.createdAt)}</time>
                  <a
                    href={replyLink(row.email)}
                    className="inline-flex items-center gap-1 underline"
                  >
                    <Mail className="size-3" aria-hidden />
                    {row.email}
                  </a>
                  <span>
                    {row.signedIn ? "ログイン中" : "ログインせずに"}・{CONTACT_FROM_LABEL[row.from]}から
                  </span>
                </div>
                <p className="text-sm whitespace-pre-wrap break-words">{row.body}</p>
                <p className="text-xs break-all text-muted-foreground">
                  {row.userAgent}（版 {row.build.slice(0, 7)}）
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void setRead({ id: row.id, read: fresh }).catch(() => toast.error("変えられませんでした"))
                    }
                  >
                    {fresh ? "既読にする" : "未読に戻す"}
                  </Button>
                  <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setRemoving(row.id)}>
                    削除
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>このお問い合わせを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>削除すると元に戻せません。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (removing) void remove({ id: removing }).catch(() => toast.error("削除できませんでした"));
                setRemoving(null);
              }}
            >
              削除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
