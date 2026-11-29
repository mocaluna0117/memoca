"use client";

import { FilePlus2, FolderPlus, Lock, MessageSquare, Search, Settings, Trash2, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useOpenQuickNote } from "@/components/notes/quick-entry";
import { useLockActions } from "@/components/vault/use-lock-actions";
import { useSearch } from "@/lib/hooks/use-search";
import { lockedSearchNote } from "@/lib/search/rows";
import { contactHref } from "@/lib/contact";
import { actionsFor } from "@/lib/search/palette-actions";
import { useSidebarMode } from "@/lib/hooks/use-sidebar-mode";
import { useWorkspace } from "@/lib/hooks/workspace";
import { useGoTo } from "@/lib/hooks/use-go-to";
import { createFolder, setNotePinned } from "@/lib/sync/mutations";
import { t } from "@/lib/i18n/ja";
import { NoteName } from "@/components/search/note-name";

/**
 * Search and the common actions behind one shortcut.
 *
 * Everything it searches is already on the device, so it answers instantly and
 * works with no network.
 */
export function CommandPalette() {
  const { createNoteIn } = useLockActions();
  const goTo = useGoTo();
  const openQuickNote = useOpenQuickNote();
  const { selection, navigate } = useWorkspace();
  const [sidebarMode] = useSidebarMode();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The index is every note on the device: built only while the palette is open.
  const { hits, locked } = useSearch(query, { enabled: open });
  const lockedNote = query.trim().length > 0 ? lockedSearchNote(locked) : null;
  const shown = actionsFor(query);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const run = (action: () => void | Promise<void>) => {
    setOpen(false);
    void action();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        className="top-1/4 translate-y-0 overflow-hidden rounded-xl! p-0 sm:max-w-lg"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{t.nav.search}</DialogTitle>
          <DialogDescription>メモを探す、または操作を選ぶ</DialogDescription>
        </DialogHeader>
        {/* Results already come from the local index, ranked; cmdk must not
            re-rank or hide them. */}
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="メモを検索、または操作を入力"
            value={query}
            onValueChange={setQuery}
          />
          <CommandList>
            <CommandEmpty>{t.empty.noResults}</CommandEmpty>

            {hits.length > 0 ? (
              <CommandGroup heading="メモ">
                {hits.slice(0, 8).map((hit) => (
                  <CommandItem
                    key={hit.noteId}
                    value={hit.noteId}
                    onSelect={() =>
                      run(() =>
                        // In its folder, where the sidebar shows notes in theirs
                        // (as one opened from there is): no list beside it.
                        navigate(
                          sidebarMode === "explorer"
                            ? { folderId: hit.folderId, pinned: false, noteId: hit.noteId }
                            : { noteId: hit.noteId },
                        ),
                      )
                    }
                  >
                    {hit.locked ? <Lock className="size-4 opacity-70" aria-hidden /> : null}
                    <NoteName hit={hit} className="min-w-0 flex-1 truncate" />
                    {hit.folderName ? (
                      <span className="ml-auto max-w-[40%] shrink-0 truncate text-xs text-muted-foreground">
                        {hit.folderName}
                      </span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {lockedNote ? (
              <p className="flex items-center gap-1.5 px-3 pt-1 pb-2 text-xs text-muted-foreground">
                <Lock className="size-3 shrink-0 opacity-60" aria-hidden />
                {lockedNote}
              </p>
            ) : null}

            {shown.size > 0 ? (
              <>
                <CommandSeparator />

                <CommandGroup heading="操作">
                  {shown.has("quick-note") ? (
                    <CommandItem value="quick-note" onSelect={() => run(openQuickNote)}>
                      <Zap className="size-4 opacity-70" aria-hidden />
                      {t.nav.quick}
                    </CommandItem>
                  ) : null}
                  {shown.has("new-note") ? (
                    <CommandItem
                      value="new-note"
                      onSelect={() =>
                        run(async () => {
                          const noteId = await createNoteIn(selection.folderId);
                          // Made in the pinned view: pinned, to be in it.
                          if (noteId && selection.pinned) await setNotePinned(noteId, true);
                          if (noteId) navigate({ noteId });
                        })
                      }
                    >
                      <FilePlus2 className="size-4 opacity-70" aria-hidden />
                      {t.action.newNote}
                    </CommandItem>
                  ) : null}
                  {shown.has("new-folder") ? (
                    <CommandItem
                      value="new-folder"
                      onSelect={() =>
                        run(async () => {
                          const id = await createFolder({ parentId: null, name: "新しいフォルダ" });
                          navigate({ folderId: id, noteId: null });
                        })
                      }
                    >
                      <FolderPlus className="size-4 opacity-70" aria-hidden />
                      {t.action.addFolder}
                    </CommandItem>
                  ) : null}
                  {shown.has("search") ? (
                    <CommandItem
                      value="search"
                      onSelect={() => run(() => goTo("/app/search"))}
                    >
                      <Search className="size-4 opacity-70" aria-hidden />
                      {t.nav.search}
                    </CommandItem>
                  ) : null}
                  {shown.has("trash") ? (
                    <CommandItem
                      value="trash"
                      onSelect={() => run(() => goTo("/app/trash"))}
                    >
                      <Trash2 className="size-4 opacity-70" aria-hidden />
                      {t.nav.trash}
                    </CommandItem>
                  ) : null}
                  {shown.has("settings") ? (
                    <CommandItem
                      value="settings"
                      onSelect={() => run(() => goTo("/app/settings"))}
                    >
                      <Settings className="size-4 opacity-70" aria-hidden />
                      {t.nav.settings}
                    </CommandItem>
                  ) : null}
                  {shown.has("contact") ? (
                    <CommandItem
                      value="contact"
                      onSelect={() => run(() => goTo(contactHref("palette")))}
                    >
                      <MessageSquare className="size-4 opacity-70" aria-hidden />
                      {t.nav.contact}
                    </CommandItem>
                  ) : null}
                </CommandGroup>
              </>
            ) : null}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
