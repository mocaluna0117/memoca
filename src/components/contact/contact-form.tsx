"use client";

import { useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { CheckCircle2, Loader2, Send } from "lucide-react";
import { useId, useState } from "react";
import { api } from "@convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PAGE_BUILD } from "@/lib/build";
import { type ContactFrom, MAX_CONTACT_LENGTH } from "@/lib/contact";

/** What the site's relay said was wrong (app/api/inquiry), in its words. */
class NotSent extends Error {
  constructor(readonly said: unknown) {
    super("inquiry not sent");
  }
}

/** What the server said was wrong, in its words; else something general. */
function reason(error: unknown): string {
  const data =
    error instanceof ConvexError ? error.data : error instanceof NotSent ? error.said : undefined;
  const message = (data as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string"
    ? message
    : "送れませんでした。インターネットにつながっているか確かめて、もう一度送ってください。";
}

/**
 * Sent signed out: through the site (app/api/inquiry), which says to Convex
 * who sent it, so a script sending many from one place fills no one else's
 * hour.
 */
async function sendSignedOut(sent: Record<string, unknown>): Promise<void> {
  const response = await fetch("/api/inquiry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sent),
  });
  if (!response.ok) throw new NotSent(await response.json().catch(() => null));
}

/**
 * お問い合わせ: what to write, sent to Memoca's admins (convex/inquiries).
 * Someone signed in is answered at their account's address (`accountEmail`);
 * someone signed out gives one. What goes with it is said under the button.
 * A field no person sees is there for bots to fill in: what they send is
 * kept nowhere.
 */
export function ContactForm({ from, accountEmail }: { from: ContactFrom; accountEmail: string | null }) {
  const send = useMutation(api.inquiries.send);
  const [body, setBody] = useState("");
  const [email, setEmail] = useState("");
  const [website, setWebsite] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const bodyId = useId();
  const emailId = useId();

  if (sent) {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg border bg-card px-4 py-4">
        <p className="flex items-center gap-2 text-sm font-medium">
          <CheckCircle2 className="size-4 text-emerald-600" aria-hidden />
          送りました。ありがとうございます。
        </p>
        <p className="text-sm text-muted-foreground">
          お返事が必要なものには、{accountEmail ?? email.trim()} あてにメールでお返事します。
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setBody("");
            setSent(false);
          }}
        >
          もう 1 件送る
        </Button>
      </div>
    );
  }

  const tooLong = body.length > MAX_CONTACT_LENGTH;
  const ready = body.trim() !== "" && !tooLong && (accountEmail !== null || email.trim() !== "");

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!ready || sending) return;
        setSending(true);
        setError(null);
        try {
          const sent = {
            body,
            from,
            userAgent: navigator.userAgent,
            build: PAGE_BUILD,
            ...(website ? { website } : {}),
          };
          if (accountEmail === null) await sendSignedOut({ ...sent, email });
          else await send(sent);
          setSent(true);
        } catch (failure) {
          setError(reason(failure));
        } finally {
          setSending(false);
        }
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={bodyId}>お問い合わせの内容</Label>
        <Textarea
          id={bodyId}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          rows={8}
          placeholder="困っていること、気づいた不具合、ほしい機能など、何でもどうぞ。不具合のときは、どの画面で何をしたらどうなったかを書いていただけると助かります。"
          aria-invalid={tooLong || undefined}
          required
        />
        <p className={tooLong ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {body.length} / {MAX_CONTACT_LENGTH} 文字
        </p>
      </div>

      {accountEmail === null ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={emailId}>返信先のメールアドレス</Label>
          <Input
            id={emailId}
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          お返事は、アカウントのメールアドレス（{accountEmail}）あてにお送りします。
        </p>
      )}

      {/* For bots alone: out of sight, out of the tab order, never filled in by a person. */}
      <div aria-hidden className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <label>
          ウェブサイト
          <input
            type="text"
            name="website"
            tabIndex={-1}
            autoComplete="off"
            value={website}
            onChange={(event) => setWebsite(event.target.value)}
          />
        </label>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col items-start gap-2">
        <Button type="submit" disabled={!ready || sending} className="gap-2">
          {sending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Send className="size-4" aria-hidden />}
          送る
        </Button>
        <p className="text-xs text-muted-foreground">
          内容と返信先のメールアドレスのほか、使っている端末とブラウザの種類、Memoca の版がいっしょに届きます。メモの中身は届きません。
        </p>
      </div>
    </form>
  );
}
