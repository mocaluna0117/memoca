"use client";

import {
  ArrowLeft,
  FileDown,
  FolderInput,
  History,
  LayoutTemplate,
  Lock,
  LockOpen,
  MoreHorizontal,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SyncBadge } from "@/components/shell/sync-badge";
import { VaultBadge } from "@/components/vault/vault-badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useNote } from "@/lib/hooks/data";
import { useNoteTitle, useVaultUnlocked } from "@/lib/hooks/use-decrypted";
import { noteName } from "@/lib/note-name";
import { vault } from "@/lib/crypto/vault";
import { useMenuDialog } from "@/lib/hooks/use-menu-dialog";
import { requestVault } from "@/lib/store/vault-gate";
import { useOpenVaultLabel } from "@/lib/vault/use-vault-labels";
import { useFolders } from "@/lib/hooks/data";
import { trashedFolderIds } from "@/lib/tree";
import { coveringFolderOf, lockCoverage, needsLock } from "@/lib/vault/model";
import { type LockReport, changeNote } from "@/lib/vault/cascade";
import { useConvex } from "convex/react";
import { useSyncEngine } from "@/components/providers/sync-provider";
import { HeldUnlockBanner, useHeldUnlock } from "@/components/vault/held-unlock-banner";
import { copiesLeftNotice, useLockActions } from "@/components/vault/use-lock-actions";
import { FolderPicker } from "@/components/folders/folder-picker";
import { VersionHistory } from "@/components/notes/version-history";
import { NoteBacklinks } from "@/components/notes/note-backlinks";
import { useNotePlace } from "@/components/notes/use-note-place";
import { enterFromTitle } from "@/components/editor/title-enter";
import {
  renameNote,
  setNotePinned,
  setFolderTrashed,
  setNoteTrashed,
  settleNoteTitle,
  typingTitle,
} from "@/lib/sync/mutations";
import { db } from "@/lib/db";
import { t } from "@/lib/i18n/ja";
import { downloadBlockFile } from "@/components/editor/file-download-button";
import {
  TEMPLATES_FOLDER_ID,
  TemplateUnavailableError,
  applyTemplate,
  saveAsTemplate,
} from "@/lib/templates";
import { TemplatePicker } from "@/components/notes/template-picker";
import { useWorkspace } from "@/lib/hooks/workspace";

/** Long enough to coalesce typing, short enough not to feel unsaved. */
const TITLE_DEBOUNCE_MS = 250;

/**
 * Title saves under way. A locked note's title is encrypted as it is saved,
 * so a save that has started must finish before the vault drops its key.
 * Tracked here rather than per pane, since it has to outlive the pane.
 */
const titleSaves = new Set<Promise<void>>();

/** Saves a title as it is typed: numbered, if need be, only once the field is left. */
function saveTitle(noteId: string, value: string): Promise<void> {
  const saving = renameNote(noteId, value, { settle: false }).finally(() => titleSaves.delete(saving));
  titleSaves.add(saving);
  return saving;
}

vault.onBeforeClose({
  save: async () => {
    await Promise.allSettled([...titleSaves]);
  },
  pending: () => titleSaves.size > 0,
});

// BlockNote touches the DOM on construction, so it never renders on the server.
const NoteEditor = dynamic(
  () => import("@/components/editor/note-editor").then((m) => m.NoteEditor),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-3 px-4 py-6 sm:px-10">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-4 w-full" />
      </div>
    ),
  },
);

export function NotePane({
  noteId,
  onBack,
}: {
  noteId: string;
  onBack: () => void;
}) {
  const note = useNote(noteId);
  const title = useNoteTitle(note);
  /** What the lock dialogs call the note: its title, or the first line standing in for one. */
  const name = noteName(title, note?.locked ? null : note?.preview);
  const calledBy = name.untitled ? null : name.text;
  const unlocked = useVaultUnlocked();
  const openLabel = useOpenVaultLabel();
  const { toggleNoteLock, moveNoteTo } = useLockActions();
  const client = useConvex();
  const engine = useSyncEngine();
  const folders = useFolders();
  const coverage = useMemo(() => lockCoverage(folders), [folders]);
  const menu = useMenuDialog();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const { navigate } = useWorkspace();
  const [exporting, setExporting] = useState(false);
  // The header's height, for an open toggle's line to stay just below it as
  // the page scrolls on a phone (--memoca-sticky-top, in globals.css).
  // Watched from when it is shown: not while the note is still loading.
  const [header, setHeader] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const pane = header?.parentElement;
    if (!header || !pane) return;
    const observer = new ResizeObserver(() =>
      pane.style.setProperty("--note-header-height", `${header.getBoundingClientRect().height}px`),
    );
    observer.observe(header);
    return () => observer.disconnect();
  }, [header]);
  // On wide screens the note scrolls in its own pane, which stays mounted
  // from note to note, and on a phone the page does: either way, a note
  // opens where it was last read on this device, or at its top.
  const body = useNotePlace(noteId, header, Boolean(note?.locked) && !unlocked);

  /**
   * The title field is a controlled draft that knows which note it belongs to
   * and whether the person has touched it.
   *
   * Both matter: switching notes while a debounce is in flight must not write
   * the old title onto the new note, and a stored title arriving a moment later
   * must not wipe what is already being typed.
   */
  const [draft, setDraft] = useState({ noteId, value: title, dirty: false });
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [history, setHistory] = useState(false);
  const [applying, setApplying] = useState(false);
  // Its dialogs drawn from the first time its menu (where they are opened
  // from) is, and kept after (to close as they do): their lists read while
  // the menu is looked at, not empty for a moment as one opens. Never
  // opened, they were drawn again, closed, with each note opened (five times
  // or so each), and the templates' and folders' lists in them read again
  // with every save of the note being written.
  const [menuOpen, setMenuOpen] = useState(false);
  const dialogsOnce = useOpenedOnce(menuOpen || moving || history || applying);
  // Unlocked elsewhere with no proof it was the person's: kept locked here, and read only.
  const heldUnlock = useHeldUnlock(noteId);

  if (draft.noteId !== noteId) {
    setDraft({ noteId, value: note ? title : "", dirty: false });
  } else if (note && !draft.dirty && draft.value !== title) {
    // Adopt a title that changed elsewhere, but only while the field is idle.
    setDraft({ noteId, value: title, dirty: false });
  } else if (note && draft.dirty && draft.value === title) {
    // The edit has been saved; allow remote changes to flow in again.
    setDraft({ noteId, value: title, dirty: false });
  }

  const pendingTitle = useRef<{ noteId: string; value: string } | null>(null);
  const titleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!draft.dirty || draft.noteId !== noteId || draft.value === title) {
      // Nothing left to save. A value left behind here would be saved again
      // later, with a fresh timestamp, over any rename made in the meantime.
      pendingTitle.current = null;
      return;
    }
    pendingTitle.current = { noteId: draft.noteId, value: draft.value };
    const handle = setTimeout(() => {
      pendingTitle.current = null;
      void saveTitle(draft.noteId, draft.value);
    }, TITLE_DEBOUNCE_MS);
    titleTimer.current = handle;
    return () => clearTimeout(handle);
  }, [draft, title, noteId]);

  // A locked note's title can only be written while the vault is open, so a
  // title still waiting on its debounce is saved before the vault closes.
  useEffect(
    () =>
      vault.onBeforeClose({
        save: async () => {
          const pending = pendingTitle.current;
          pendingTitle.current = null;
          if (pending) await saveTitle(pending.noteId, pending.value);
        },
        pending: () => pendingTitle.current !== null,
      }),
    [],
  );

  // A debounce still counting when the pane leaves this note, or goes away
  // entirely, would lose the edit. Keyed on the note so the cleanup runs at
  // exactly those two moments and not on every keystroke.
  useEffect(
    () => () => {
      const pending = pendingTitle.current;
      pendingTitle.current = null;
      if (pending) void saveTitle(pending.noteId, pending.value);
    },
    [noteId],
  );

  if (note === undefined) {
    return (
      <div className="space-y-3 px-4 py-6 sm:px-10">
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-4 w-full" />
      </div>
    );
  }
  if (note === null) {
    return (
      <div className="text-muted-foreground flex flex-1 items-center justify-center text-sm">
        メモが見つかりません
      </div>
    );
  }

  const coverId = coveringFolderOf(note, coverage);
  const coverName = coverId ? (folders.find((f) => f.folderId === coverId)?.name ?? "ロックされたフォルダ") : null;

  /** Encrypts a note that sits unencrypted in a locked folder. */
  const lockNow = async () => {
    const answer = await requestVault({ kind: "lockNote", title: calledBy }, { gesture: true });
    if (!answer.ok) return;
    setBusy(true);
    const release = vault.hold();
    const report: LockReport = { copiesLeft: 0 };
    try {
      // For the lock of the folder named above it.
      const reason = await changeNote(client, engine(), noteId, "lock", "folder", report, {
        lock: coverId,
      });
      if (reason !== null) toast.error("ロックできませんでした。もう一度お試しください。");
      else if (report.copiesLeft > 0) toast.warning(`メモをロックしました。${copiesLeftNotice(report.copiesLeft, true)}`);
      else toast.success("メモをロックしました");
    } catch {
      toast.error("ロックできませんでした。インターネット接続を確認して、もう一度お試しください。");
    } finally {
      release();
      setBusy(false);
    }
  };

  const toggleLock = async () => {
    setBusy(true);
    try {
      await toggleNoteLock(
        note,
        // The title is only known while it is readable.
        note.locked && !unlocked ? null : calledBy,
        menuTrigger.current,
      );
    } finally {
      setBusy(false);
    }
  };

  const hidden = note.locked && !unlocked;

  /**
   * Saves the note as a PDF, as it looks (see noteToPdf), under its name,
   * saying how far it has come as it is made.
   */
  const exportPdf = async () => {
    const editor = body.current?.querySelector<HTMLElement>(".memoca-editor");
    if (!editor || exporting) return;
    setExporting(true);
    try {
      const { noteToPdf } = await import("@/lib/export/note-pdf");
      const pdf = await noteToPdf({ body: editor, titleField: titleField.current, title: name.text });
      const url = URL.createObjectURL(pdf);
      await downloadBlockFile({}, url, `${name.text}.pdf`);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      // Cancelled from its cover: nothing went wrong.
      if ((error as { name?: unknown } | null)?.name === "AbortError") return;
      toast.error(t.exportPdf.failed);
    } finally {
      setExporting(false);
    }
  };
  // In a locked folder but not yet encrypted: typing more would only add
  // plaintext, so it is read-only until the lock goes on.
  const pendingLock = needsLock(note, coverage);
  const held = note.locked && heldUnlock !== "none";
  // In the trash, itself or with a folder it is in: opened all the same (by
  // the browser's Back, an old link, or still open as its folder went),
  // it was written in as any note, with nothing to say where it was nor
  // that it would be gone for good in time. Said so, and read only, until
  // it is taken out.
  const trashedFolder =
    note.deletedAt === null && note.folderId !== null && trashedFolderIds(folders).has(note.folderId)
      ? (() => {
          // The one put in the trash: the highest of those above the note that is.
          let at = folders.find((f) => f.folderId === note.folderId) ?? null;
          let put = at;
          while (at && at.parentId !== null) {
            at = folders.find((f) => f.folderId === at!.parentId) ?? null;
            if (at && at.deletedAt !== null) put = at;
          }
          return put?.deletedAt !== null ? put : null;
        })()
      : null;
  const inTrash = note.deletedAt !== null || trashedFolder !== null;
  const takeOut = async () => {
    if (note.deletedAt !== null) await setNoteTrashed(noteId, false);
    else if (trashedFolder) await setFolderTrashed(trashedFolder.folderId, false);
  };

  return (
    <div className="memoca-note-pane flex h-full min-h-0 flex-col">
      <header
        ref={setHeader}
        className="bg-background/95 supports-[backdrop-filter]:bg-background/80 sticky top-0 z-20 flex items-center gap-1 border-b px-2 py-2 backdrop-blur"
        style={{ top: "env(safe-area-inset-top, 0px)" }}
      >
        <Button
          variant="ghost"
          size="icon"
          className="md:hidden"
          onClick={onBack}
          aria-label="戻る"
        >
          <ArrowLeft className="size-5" aria-hidden />
        </Button>

        <Input
          value={hidden ? t.empty.lockedNote : draft.value}
          onChange={(event) =>
            setDraft({ noteId, value: event.target.value, dirty: true })
          }
          disabled={hidden || pendingLock || inTrash || held}
          onFocus={() => typingTitle(noteId)}
          // Left: what was typed saved now, and numbered if another note
          // of its folder has that name (lib/note-titles); the field shows
          // the name it was given.
          onBlur={() => {
            typingTitle(null);
            if (titleTimer.current) clearTimeout(titleTimer.current);
            const value = draft.dirty && draft.noteId === noteId ? draft.value : null;
            pendingTitle.current = null;
            void (async () => {
              if (value !== null) await saveTitle(noteId, value);
              await settleNoteTitle(noteId);
              if (value === null) return;
              const named = (await db().notes.get(noteId))?.title ?? value;
              setDraft((current) =>
                current.noteId === noteId && current.value === value
                  ? { noteId, value: named, dirty: false }
                  : current,
              );
            })();
          }}
          onKeyDown={(event) => {
            // Down into the note, as in a document; not while a word is still
            // being written with the input method (Safari says so by keyCode 229
            // alone on the Enter that commits it).
            if (event.key !== "Enter" || event.shiftKey) return;
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (enterFromTitle(noteId)) event.preventDefault();
          }}
          placeholder="タイトル"
          aria-label="メモのタイトル"
          ref={titleField}
          className="h-9 flex-1 border-0 bg-transparent px-2 text-base font-medium shadow-none focus-visible:ring-0 dark:bg-transparent"
        />

        {/* Pinned: said beside the title, and taken off from there. */}
        {note.pinned ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="ピン留め中（押すと外します）"
            title="ピン留め中（押すと外します）"
            onClick={() => void setNotePinned(noteId, false)}
          >
            <Pin className="size-4 fill-current text-amber-500" aria-hidden />
          </Button>
        ) : null}
        {note.locked ? <VaultBadge compact /> : null}
        <SyncBadge className="mr-1" />

        <DropdownMenu onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button ref={menuTrigger} variant="ghost" size="icon" aria-label="メモの操作">
              <MoreHorizontal className="size-5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-48"
            onCloseAutoFocus={menu.onCloseAutoFocus}
          >
            <DropdownMenuItem onSelect={() => void setNotePinned(noteId, !note.pinned)}>
              {note.pinned ? (
                <PinOff className="size-4" aria-hidden />
              ) : (
                <Pin className="size-4" aria-hidden />
              )}
              {note.pinned ? t.action.unpin : t.action.pin}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => menu.openDialog(() => setMoving(true))}>
              <FolderInput className="size-4" aria-hidden />
              {t.action.move}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={hidden || pendingLock || held}
              onSelect={() => menu.openDialog(() => setApplying(true))}
            >
              <LayoutTemplate className="size-4" aria-hidden />
              {t.templates.apply}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={hidden || note.locked || note.folderId === TEMPLATES_FOLDER_ID}
              onSelect={async () => {
                try {
                  const templateId = await saveAsTemplate(noteId, name.untitled ? "" : name.text);
                  toast.success(t.templates.saved, {
                    action: {
                      label: t.templates.open,
                      onClick: () => navigate({ folderId: TEMPLATES_FOLDER_ID, noteId: templateId }),
                    },
                  });
                } catch {
                  toast.error(note.locked ? t.templates.lockedNote : "テンプレートとして保存できませんでした。");
                }
              }}
            >
              <LayoutTemplate className="size-4" aria-hidden />
              {t.templates.saveAs}
            </DropdownMenuItem>
            {note.folderId === TEMPLATES_FOLDER_ID ? null : coverName ? (
              // Its folder's lock covers it: taking that off, or moving the
              // note out, is what unlocks it.
              <DropdownMenuItem disabled className="flex-col items-start gap-0.5">
                <span className="flex items-center gap-1.5">
                  <Lock className="size-4" aria-hidden />
                  フォルダ「{coverName}」でロック中
                </span>
                <span className="text-muted-foreground pl-5.5 text-xs">
                  外すには、メモをフォルダの外へ移動します
                </span>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                disabled={busy}
                onSelect={() => menu.openDialog(() => void toggleLock())}
              >
                {note.locked ? (
                  <LockOpen className="size-4" aria-hidden />
                ) : (
                  <Lock className="size-4" aria-hidden />
                )}
                {note.locked ? t.action.unlock : t.action.lock}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={hidden || held}
              onSelect={() => menu.openDialog(() => setHistory(true))}
            >
              <History className="size-4" aria-hidden />
              変更履歴
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={hidden || exporting}
              onSelect={() => menu.openDialog(() => void exportPdf())}
            >
              <FileDown className="size-4" aria-hidden />
              {t.exportPdf.action}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={async () => {
                await setNoteTrashed(noteId, true);
                onBack();
                toast("ゴミ箱に移動しました", {
                  action: {
                    label: "元に戻す",
                    onClick: () => void setNoteTrashed(noteId, false),
                  },
                });
              }}
            >
              <Trash2 className="size-4" aria-hidden />
              {t.action.delete}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div
        ref={body}
        data-scroll="note"
        // The note's own scroller on a wider screen only: on a phone it never
        // overflows and the page scrolls, so containing it here would stop a
        // finger on the note from scrolling anything, and a scroller (even
        // one that never scrolls) would hold an open toggle's line, kept at
        // the top as the note scrolls, to itself rather than the screen.
        className="min-h-0 flex-1 md:overflow-y-auto md:overscroll-y-contain"
      >
        {hidden ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <Lock className="text-muted-foreground size-8" aria-hidden />
            <p className="text-sm font-medium">このメモはロックされています</p>
            <p className="text-muted-foreground text-xs">読むには金庫を開いてください。</p>
            <Button
              className="mt-2"
              onClick={(event) =>
                void requestVault(
                  { kind: "open", from: "note" },
                  { gesture: true, returnFocus: event.currentTarget },
                )
              }
            >
              {openLabel}
            </Button>
          </div>
        ) : (
          <>
            {held ? <HeldUnlockBanner noteId={noteId} checked={heldUnlock === "checked"} /> : null}
            {pendingLock ? (
              <div role="status" className="bg-muted/60 flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
                <Lock className="text-muted-foreground size-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  {/* Locked by the repair pass only if this device set out to (vault/cascade lockUncovered). */}
                  このメモはロックされたフォルダにありますが、まだ暗号化されていません。この端末やほかの端末でロックしている途中なら、まもなくロックされます。心当たりがなければ、内容を確かめてから「いますぐロック」を押してください。ロックするまで編集できません。
                </span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void lockNow()}>
                  いますぐロック
                </Button>
              </div>
            ) : null}
            {inTrash ? (
              <div role="status" className="bg-muted/60 flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
                <Trash2 className="text-muted-foreground size-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  {trashedFolder
                    ? `このメモは、ゴミ箱に入れたフォルダ「${trashedFolder.name ?? "ロックされたフォルダ"}」の中にあります。編集するには、フォルダを復元してください。`
                    : "このメモはゴミ箱にあります。編集するには、復元してください。"}
                </span>
                <Button size="sm" variant="outline" onClick={() => void takeOut()}>
                  {t.action.restore}
                </Button>
              </div>
            ) : null}
            <NoteEditor noteId={noteId} locked={note.locked} readOnly={pendingLock || inTrash || held} />
            <NoteBacklinks noteId={noteId} />
          </>
        )}
      </div>

      {dialogsOnce ? (
        <FolderPicker
          open={moving}
          onOpenChange={setMoving}
          rootLabel={t.action.topLevel}
          onPick={(folderId) => moveNoteTo(note, folderId, menuTrigger.current)}
        />
      ) : null}
      {dialogsOnce ? <VersionHistory noteId={noteId} open={history} onOpenChange={setHistory} /> : null}
      {dialogsOnce ? (
        <TemplatePicker
          open={applying}
          onOpenChange={setApplying}
          onPick={async (templateId) => {
            try {
              // Its title too, for a note with none yet.
              await applyTemplate(noteId, templateId, { withTitle: draft.value.trim() === "" });
            } catch (error) {
              toast.error(
                error instanceof TemplateUnavailableError
                  ? t.templates.unavailable
                  : "テンプレートを適用できませんでした。",
              );
            }
          }}
          onEdit={() => navigate({ folderId: TEMPLATES_FOLDER_ID, noteId: null })}
        />
      ) : null}
    </div>
  );
}

/** Whether `open` has ever been true: from then on, it stays so. */
function useOpenedOnce(open: boolean): boolean {
  const [once, setOnce] = useState(open);
  if (open && !once) setOnce(true);
  return once || open;
}
