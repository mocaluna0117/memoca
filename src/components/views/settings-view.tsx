"use client";

import { useConvex, useMutation } from "convex/react";
import { CircleHelp, Download, Loader2, LogOut, MessageSquare, Smartphone } from "lucide-react";
import { useTheme } from "next-themes";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useClientValue, useMediaQuery } from "@/lib/hooks/use-client-value";
import { SIDEBAR_MODES, type SidebarMode, useSidebarMode } from "@/lib/hooks/use-sidebar-mode";
import { api } from "@convex/_generated/api";
import { useStorageUsage, useSync } from "@/components/providers/sync-provider";
import { SHOW_WELCOME, setGuide } from "@/lib/guide";
import { MobileHeader } from "@/components/shell/app-shell";
import { VaultSettings } from "@/components/vault/vault-settings";
import { ImageDiagnostics } from "@/components/settings/image-diagnostics";
import { ConvertImages } from "@/components/settings/convert-images";
import { ExportAll } from "@/components/settings/export-all";
import { SignOutElsewhere } from "@/components/settings/sign-out-elsewhere";
import { StorageBreakdown } from "@/components/settings/storage-breakdown";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { signOut } from "@/lib/auth/client";
import { UnsentDialog } from "@/components/auth/unsent-warning";
import { type Unsent, anyUnsent, unsentOnDevice } from "@/lib/sync/unsent";
import { formatBytes } from "@/lib/bytes";
import { resetLocalData } from "@/lib/db";
import { DesktopHotkeys } from "@/components/settings/desktop-hotkeys";
import { QuickLimits } from "@/components/settings/quick-limits";
import { DesktopPin } from "@/components/settings/desktop-pin";
import { StylePicker } from "@/components/settings/style-picker";
import { ViewLink } from "@/components/shell/view-link";
import { contactHref } from "@/lib/contact";
import { turnOff } from "@/lib/notify/push";
import { t } from "@/lib/i18n/ja";

function Section({
  id,
  title,
  description,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-6 space-y-3">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {description ? (
          <p className="text-muted-foreground text-sm leading-relaxed">{description}</p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

export default function SettingsView() {
  const router = useRouter();
  const { me } = useSync();
  // The storage figures apart: they move with every push, and only this
  // section is to follow them.
  const usage = useStorageUsage();
  const { theme, setTheme } = useTheme();
  const updateSettings = useMutation(api.users.updateSettings);
  const [sidebarMode, setSidebarMode] = useSidebarMode();
  const deleteAccount = useMutation(api.users.deleteAccount);

  const [confirmDelete, setConfirmDelete] = useState(false);
  // What only this device has, asked about before signing out loses it.
  const [unsent, setUnsent] = useState<Unsent | null>(null);
  const convex = useConvex();
  const leave = async () => {
    // The Todo's reminders no longer sent to this device (another account may sign in on it).
    await turnOff(convex).catch(() => undefined);
    // The desktop app's, too: whoever signs in next turns them on for themselves.
    await window.memocaShell?.reminders?.turnOff().catch(() => undefined);
    // A guide under way is this account's: not gone on with by whoever signs in next.
    setGuide(null);
    await resetLocalData();
    // With no network the server is not told, but nothing of the account is
    // left here, and it goes on as the desktop shell's sign-out does.
    await signOut().catch(() => undefined);
    router.push("/");
  };
  const [deleting, setDeleting] = useState(false);
  const standalone = useMediaQuery("(display-mode: standalone)");
  const isIOS = useClientValue(() => /iPad|iPhone|iPod/.test(navigator.userAgent), false);
  const desktop = useClientValue(() => window.memocaShell !== undefined, false);

  // Opened from the desktop app's menu (ホットキーを変える…): at its hotkeys,
  // drawn only once the page knows it is in the app.
  useEffect(() => {
    if (desktop && window.location.hash === "#hotkeys") {
      document.getElementById("hotkeys")?.scrollIntoView();
    }
  }, [desktop]);

  useEffect(() => {
    // An installed web app should ask the browser to keep its data, which is
    // the difference between a cache that can be evicted and one that persists.
    void navigator.storage?.persist?.().catch(() => false);
  }, []);

  return (
    <div className="flex flex-1 flex-col">
      <MobileHeader title={t.nav.settings} />
      <div className="mx-auto w-full max-w-2xl space-y-8 px-4 py-6 sm:px-6">
        <h1 className="text-lg font-semibold tracking-tight">{t.nav.settings}</h1>

        <Section title={t.nav.help} description="よく使う機能の説明です。はじめの案内も、もう一度見られます。">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="gap-2" asChild>
              <ViewLink href="/app/help">
                <CircleHelp className="size-4" aria-hidden />
                使い方を見る
              </ViewLink>
            </Button>
            <Button variant="ghost" onClick={() => window.dispatchEvent(new Event(SHOW_WELCOME))}>
              はじめの案内をもう一度見る
            </Button>
          </div>
        </Section>

        <Separator />

        <Section
          title={t.nav.contact}
          description="分からないこと、不具合、ほしい機能などを、Memoca の作者に送れます。お返事はメールでお送りします。"
        >
          <Button variant="outline" className="gap-2" asChild>
            <ViewLink href={contactHref("settings")}>
              <MessageSquare className="size-4" aria-hidden />
              お問い合わせを送る
            </ViewLink>
          </Button>
        </Section>

        <Separator />

        <Section
          id="style"
          title="デザイン"
          description="色や角の丸さ、文字の形が変わります。このアカウントのすべての端末で同じになります。"
        >
          <StylePicker />
        </Section>

        <Separator />

        <Section title="外観" description="明るい画面（ライト）か、暗い画面（ダーク）か。この端末だけの設定です。">
          <Select value={theme ?? "system"} onValueChange={setTheme}>
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">端末の設定に合わせる</SelectItem>
              <SelectItem value="light">ライト</SelectItem>
              <SelectItem value="dark">ダーク</SelectItem>
            </SelectContent>
          </Select>
        </Section>

        <Separator />

        {desktop ? (
          <>
            <Section
              id="hotkeys"
              title="デスクトップ版のホットキー"
              description="どのアプリを使っているときでも、このキーで Memoca の窓を出せます。このパソコンだけの設定です。"
            >
              <DesktopHotkeys />
            </Section>

            <Separator />

            <Section
              id="pin"
              title="デスクトップ版の窓"
              description="即席メモと Memoca のウィンドウを、ほかのアプリをクリックしたときに隠すか、出したままにするかを、それぞれ選べます。このパソコンだけの設定です。"
            >
              <DesktopPin />
            </Section>

            <Separator />
          </>
        ) : null}

        <Section
          id="quick-limits"
          title="即席メモ"
          description="1 つの即席メモに入れられる画像の数と、一度に開いておけるタブの数（Todo を除く）です。画像を多くすると、即席メモの窓が重くなることがあります。減らしても、いま開いているタブや入っている画像はそのままです。この端末だけの設定です。"
        >
          <QuickLimits />
        </Section>

        <Separator />

        <Section
          title="フォルダのメモ"
          description="「フォルダの中に表示」では、VS Code のエクスプローラーのように、フォルダを開くとその中にメモが並びます。「横の一覧に表示」では、フォルダを選ぶと、サイドバーの横にメモの一覧が出ます。この端末だけの設定です。"
        >
          <Select
            value={sidebarMode}
            onValueChange={(value) => setSidebarMode(value as SidebarMode)}
          >
            <SelectTrigger className="w-48" aria-label="フォルダのメモ">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SIDEBAR_MODES.map((mode) => (
                <SelectItem key={mode.value} value={mode.value}>
                  {mode.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Section>

        <Separator />

        <Section
          title="ゴミ箱"
          description="削除したメモを残しておく期間です。過ぎたものは自動で完全に削除されます。"
        >
          <Select
            value={String(me?.settings.trashRetentionDays ?? 30)}
            onValueChange={(value) =>
              void updateSettings({ trashRetentionDays: Number(value) })
            }
          >
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="7">7 日</SelectItem>
              <SelectItem value="30">30 日</SelectItem>
              <SelectItem value="90">90 日</SelectItem>
            </SelectContent>
          </Select>
        </Section>

        <Separator />

        <Section
          title={t.vault.title}
          description="ロックしたメモの本文・タイトル・添付ファイルは、金庫の鍵で暗号化され、あなたの端末の中でだけ読めます。フォルダ名、メモの件数、更新日時は暗号化されません。"
        >
          <VaultSettings />
        </Section>

        <Separator />

        {desktop ? null : (
          <>
            <Section
              title="デスクトップ版"
              description="Mac と Windows のアプリです。どのアプリを使っていても、ホットキーで即席メモを出せます。"
            >
              <Button variant="outline" className="gap-2" asChild>
                <a href="/download" target="_blank" rel="noreferrer">
                  <Download className="size-4" aria-hidden />
                  ダウンロードのページを開く
                </a>
              </Button>
            </Section>

            <Separator />
          </>
        )}

        <Section title="ホーム画面に追加">
          {standalone ? (
            <p className="text-muted-foreground text-sm">
              アプリとして開いています。オフラインでも読み書きできます。
            </p>
          ) : isIOS ? (
            <p className="text-muted-foreground text-sm leading-relaxed">
              <Smartphone className="mr-1 inline size-4 align-text-bottom" aria-hidden />
              Safari の共有ボタンから「ホーム画面に追加」を選ぶと、アプリのように開けます。
              追加したあとは一度だけログインし直してください（Safari とはデータが分かれているためです）。
              他のアプリから送りたいときは、ショートカットアプリで
              <span className="font-mono text-xs"> /quick?text= </span>
              を開く動作を作ると共有シートから使えます。
            </p>
          ) : (
            <p className="text-muted-foreground text-sm leading-relaxed">
              ブラウザのメニューから「アプリをインストール」を選ぶと、ホーム画面から開けます。
              共有メニューから Memoca に直接送れるようにもなります。
            </p>
          )}
        </Section>

        <Separator />

        <Section title="保存容量">
          <p className="text-sm">
            {t.quota.used(
              formatBytes((usage?.usedBytes ?? 0) + (usage?.reservedBytes ?? 0)),
              formatBytes(me?.quotaBytes ?? 0),
            )}
          </p>
          <p className="text-muted-foreground text-xs">
            画像は自動で縮小して保存されます。動画は 1 本あたり{" "}
            {formatBytes(me?.limits.maxVideoBytes ?? 0)} までです。
          </p>
          {me && usage ? (
            <StorageBreakdown
              account={me.userKey}
              live={{
                quotaBytes: usage.quotaBytes,
                usedBytes: usage.usedBytes,
                reservedBytes: usage.reservedBytes,
              }}
              admin={me.role === "admin"}
            />
          ) : null}
          {usage ? <ConvertImages allowance={usage} /> : null}
          {me?.role === "admin" ? <ImageDiagnostics maxImageBytes={me.limits.maxImageBytes} /> : null}
        </Section>

        <Separator />

        <Section
          title="書き出し"
          description="ゴミ箱以外のすべてのメモを、フォルダの形のまま Markdown（.md）にして、画像などのファイルと一緒に 1 つの ZIP で保存します。ほかのアプリへの移行や、手元での保管に使えます。"
        >
          <ExportAll />
        </Section>

        <Separator />

        <Section title="アカウント" description={me?.email}>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className="gap-2"
              onClick={async () => {
                const kept = await unsentOnDevice();
                if (anyUnsent(kept)) setUnsent(kept);
                else await leave();
              }}
            >
              <LogOut className="size-4" aria-hidden />
              {t.action.signOut}
            </Button>
            <UnsentDialog
              unsent={unsent}
              onCancel={() => setUnsent(null)}
              onConfirm={() => {
                setUnsent(null);
                void leave();
              }}
            />
            <Button variant="ghost" className="text-destructive" onClick={() => setConfirmDelete(true)}>
              アカウントを削除
            </Button>
          </div>
          <SignOutElsewhere />
        </Section>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アカウントを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              すべてのメモ・フォルダ・画像・動画が完全に削除されます。取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.action.cancel}</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={async () => {
                // Not sent with no network: taken by the server only once it
                // was back, with the page waiting until then.
                if (!navigator.onLine) {
                  toast.error("オフラインのため、いまはアカウントを削除できません。インターネットに接続してからお試しください。");
                  return;
                }
                setDeleting(true);
                // This browser's push subscription dropped too: not handed to whoever signs in next.
                await turnOff(convex).catch(() => undefined);
                await window.memocaShell?.reminders?.turnOff().catch(() => undefined);
                try {
                  await deleteAccount();
                } catch {
                  setDeleting(false);
                  toast.error("アカウントを削除できませんでした。少し待ってから、もう一度お試しください。");
                  return;
                }
                await resetLocalData();
                // The sign-in is gone with the account (its session among it):
                // signing out has nothing left to end, and may say so.
                await signOut().catch(() => undefined);
                router.push("/");
              }}
            >
              {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
