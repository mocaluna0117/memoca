"use client";

import "@blocknote/core/fonts/inter.css";
import "@blocknote/shadcn/style.css";

import { type BlockNoteEditor, combineByGroup } from "@blocknote/core";
import { filterSuggestionItems } from "@blocknote/core/extensions";
import { FindBar } from "@/components/editor/find-bar";
import { atWordStart, slashMenuOpens } from "@/components/editor/menu-start";
import { findInNote } from "@/components/editor/find-in-note";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  DesktopFormattingToolbarController,
  type FloatingUIOptions,
  SideMenuController,
  GridSuggestionMenuController,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  useCreateBlockNote,
  useEditorState,
} from "@blocknote/react";
import { flip, offset, shift } from "@floating-ui/react";
import { NodeSelection } from "prosemirror-state";
import { getMultiColumnSlashMenuItems } from "@blocknote/xl-multi-column";
import { BlockNoteView } from "@blocknote/shadcn";
import { useConvex } from "convex/react";
import { useTheme } from "next-themes";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type * as Y from "yjs";
import { useAllowance, useSync } from "@/components/providers/sync-provider";
import {
  ImageCrop,
  MemocaFormattingToolbar,
  ToolbarOnImageTap,
} from "@/components/editor/image-crop";
import { ImageViewerOnDoubleClick } from "@/components/editor/image-viewer";
import { MobileBlockToolbar } from "@/components/editor/mobile-block-toolbar";
import { useRelockCopies } from "@/components/editor/use-relock-copies";
import { PlainCopyQuestionBar } from "@/components/editor/plain-copy-question";
import { Skeleton } from "@/components/ui/skeleton";
import { vault } from "@/lib/crypto/vault";
import {
  idFromRef,
  loadAttachmentBlob,
  prepareUpload,
  resolveAttachment,
  stageUpload,
} from "@/lib/media/attachments";
import { uploadRefusal } from "@/lib/media/refusal";
import { warmWebpEncoder } from "@/lib/media/webp-encoder";
import { openLinkApart, openNoteLink } from "@/lib/open-link";
import { useWorkspace } from "@/lib/hooks/workspace";
import { acquireDoc, releaseDoc } from "@/lib/sync/docs";
import { bodyFragment } from "@/lib/sync/ydoc";
import { usePlainTextCopy } from "@/components/editor/plain-copy";
import { pasteOwnImage } from "@/components/editor/copy-image";
import { pasteLink } from "@/components/editor/paste-link";
import { pasteKeepingLineBreaks } from "@/components/editor/paste-line-breaks";
import { pasteMarkingUnreadableImages } from "@/components/editor/unreadable-images";
import { paintFrame, settleRefusedBlock, showUploadPreview } from "@/components/editor/upload-preview";
import { dragHandle } from "@/components/editor/drag-handle";
import { fromTitle, linesAbove } from "@/components/editor/line-above";
import { linesBelow } from "@/components/editor/line-below";
import { mediaKeys, selectMedia } from "@/components/editor/select-media";
import { imeCommit } from "@/components/editor/ime-commit";
import { straySelection } from "@/components/editor/stray-selection";
import { onTitleEnter } from "@/components/editor/title-enter";
import { stuckToggles } from "@/components/editor/stuck-toggles";
import { computeDropPosition, toggles } from "@/components/editor/toggles";
import { japaneseLists } from "@/components/editor/japanese-lists";
import { safeMediaUrls } from "@/components/editor/safe-media-urls";
import { caretAboveKeyboard } from "@/components/editor/caret-above-keyboard";
import { sideMenuAwayOnInput } from "@/components/editor/side-menu-input";
import { DISABLED_EXTENSIONS, quoteShortcuts } from "@/components/editor/quotes";
import { NoteLinkMenu, noteLinkInput, noteLinkSlashItem } from "@/components/editor/note-links";
import { listKeys } from "@/components/editor/list-keys";
import { blockSelect } from "@/components/editor/block-select";
import { MemocaSideMenu } from "@/components/editor/block-menu";
import { itemsForSlash, turningLines } from "@/components/editor/slash-turn-line";
import { withReadings } from "@/components/editor/slash-readings";
import { DICTIONARY, SCHEMA } from "@/components/editor/schema";
import { LayoutTemplate } from "lucide-react";
import { db } from "@/lib/db";
import { t } from "@/lib/i18n/ja";
import { noteName } from "@/lib/note-name";
import {
  TEMPLATES_FOLDER_ID,
  TemplateUnavailableError,
  insertTemplate,
  isTemplate,
} from "@/lib/templates";

/** Blocks that are a file, shown as one: an image, a video, a sound, a PDF or any file. */
const MEDIA = new Set(["image", "video", "audio", "file"]);

/**
 * The toolbar of an image, a video or a file selected: inside it, along its
 * top, rather than above it, where it covered the line before it (an image
 * pasted is selected, and has its toolbar, at once). Above it, as for text,
 * when it is not twice as tall as the toolbar (a file shown by its name, a
 * small image): inside, it would hide what it is for.
 */
const OVER_MEDIA: FloatingUIOptions = {
  useFloatingOptions: {
    middleware: [
      offset(({ rects }) =>
        rects.reference.height >= rects.floating.height * 2 + 16 ? -rects.floating.height - 8 : 10,
      ),
      shift(),
      flip(),
    ],
  },
};

/** An error, in a line: its name and message, as it can be told. */
function describeFailure(error: unknown): string {
  if (error instanceof Error || (error && typeof error === "object" && "name" in error)) {
    const { name, message } = error as { name?: unknown; message?: unknown };
    return [name, message].filter((part) => typeof part === "string" && part).join(": ") || "不明";
  }
  return String(error);
}

/**
 * The note body.
 *
 * BlockNote edits the Yjs document directly, and the document manager turns
 * those changes into update rows and outbox entries. Nothing here talks to the
 * network, which is why typing works the same with or without one.
 *
 * Drawn again only as which note it is, or whether it is locked or read
 * only, changes: the pane around it is drawn again with every flush of the
 * note being typed in (its first line, when it changed), and the editor
 * with it, all of BlockNote's parts in it, for nothing.
 */
export const NoteEditor = memo(function NoteEditor({
  noteId,
  locked,
  readOnly = false,
}: {
  noteId: string;
  locked: boolean;
  readOnly?: boolean;
}) {
  // The loaded document is tagged with the note it belongs to, so a slow load
  // for a note the user has already navigated away from cannot be shown.
  const [loaded, setLoaded] = useState<{ noteId: string; doc: Y.Doc } | null>(null);
  const [failed, setFailed] = useState<{ noteId: string; why: string } | null>(null);

  useEffect(() => {
    // Let go of exactly once, by whichever comes second: the document
    // arriving or the effect being cleaned up. Both letting go of it would
    // take another holder's hold too, and the document could be destroyed
    // under them.
    let cancelled = false;
    let held = false;
    void acquireDoc(noteId).then(
      (doc) => {
        if (cancelled) void releaseDoc(noteId);
        else {
          held = true;
          setLoaded({ noteId, doc });
        }
      },
      // A locked note whose key this vault cannot open. Say so instead of
      // showing a skeleton forever.
      (error: unknown) => {
        console.error("Could not open the note", noteId, error);
        if (!cancelled) setFailed({ noteId, why: describeFailure(error) });
      },
    );
    return () => {
      cancelled = true;
      if (held) void releaseDoc(noteId);
    };
  }, [noteId]);

  const doc = loaded?.noteId === noteId ? loaded.doc : null;

  if (locked && !vault.isUnlocked) return null;
  if (failed?.noteId === noteId) {
    return (
      <div role="alert" className="space-y-1 px-4 py-6 text-sm text-muted-foreground sm:px-10">
        <p>このメモを開けませんでした。金庫の鍵が合わない可能性があります。</p>
        {/* What went wrong, for whoever looks into it. */}
        <p className="text-xs break-all opacity-70">（{failed.why}）</p>
      </div>
    );
  }
  if (!doc) {
    return (
      <div className="space-y-3 px-4 py-6 sm:px-10">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
      </div>
    );
  }
  return (
    <EditorSurface key={noteId} noteId={noteId} doc={doc} locked={locked} readOnly={readOnly} />
  );
});

function EditorSurface({
  noteId,
  doc,
  locked,
  readOnly,
}: {
  noteId: string;
  doc: Y.Doc;
  locked: boolean;
  readOnly: boolean;
}) {
  const client = useConvex();
  const { me } = useSync();
  // The storage figures at the moment a file arrives: not read through `me`,
  // which would draw the editor again with every push while typing.
  const allowance = useAllowance();
  const { resolvedTheme } = useTheme();
  // Read when a file arrives: BlockNote keeps the uploadFile it was made with,
  // so what that sees has to be looked up, not remembered.
  const latest = useRef({ locked });
  useEffect(() => {
    latest.current = { locked };
  }, [me, locked]);
  const editorRef = useRef<BlockNoteEditor | null>(null);
  // A link clicked in a note: one to a note opens it here, any other apart
  // from the app's window (see openLinkApart). Opened by what the workspace
  // has when it is clicked.
  const { openNote } = useWorkspace();
  const openNoteRef = useRef(openNote);
  useEffect(() => {
    openNoteRef.current = openNote;
  }, [openNote]);
  const links = useMemo(
    () => ({
      onClick: (event: MouseEvent) =>
        openNoteLink(event, (id) => openNoteRef.current(id)) || openLinkApart(event),
    }),
    [],
  );
  // Where the canvas cannot write WebP, the encoder is fetched while there is
  // a network, ready for the first image.
  useEffect(() => {
    void warmWebpEncoder();
  }, []);

  const uploadFile = useCallback(
    async (file: File, blockId?: string) => {
      const { locked: lockedNow } = latest.current;
      const figures = allowance();
      // An image is shown at once, from the file itself, while it is made
      // smaller and staged; the block is drawn again with the staged file.
      const release = showUploadPreview(editorRef.current, blockId, file);
      try {
        // On the screen before reading and drawing the image holds the thread.
        await paintFrame();
        // Checked before it is staged: a refusal later happens in the
        // background, with nobody to tell.
        const prepared = await prepareUpload(file, figures, { locked: lockedNow });
        return await stageUpload({ noteId, file, locked: lockedNow, prepared });
      } catch (error) {
        toast.error(uploadRefusal(error));
        settleRefusedBlock(editorRef.current, blockId, file);
        throw error;
      } finally {
        release();
      }
    },
    [noteId, allowance],
  );

  const resolveFileUrl = useCallback(
    async (url: string) => {
      const id = idFromRef(url);
      if (!id) return url;
      const forLocked = latest.current.locked ? "wait" : "no";
      return (await resolveAttachment(client, id, { forLocked })) ?? url;
    },
    [client],
  );

  const options = useMemo(
    // uploadFile reads its refs when a file arrives, never while rendering:
    // BlockNote only calls it for a paste, a drop or the file panel. So do
    // the links' when one is clicked.
    // eslint-disable-next-line react-hooks/refs
    () =>
      withCollaboration({
        collaboration: {
          fragment: bodyFragment(doc),
          // Single-user app: no provider means no awareness traffic and no
          // remote cursors, but undo/redo stays Yjs-aware.
          user: { name: me?.name ?? "自分", color: "#0ea5e9" },
        },
        schema: SCHEMA,
        dictionary: DICTIONARY,
        // BlockNote's animations mark a block whose type just changed with
        // what it was (data-prev-type), and its list markers are drawn only
        // where that mark is absent or says the same. Every note opens with
        // its first block seen to change, from the empty line a new editor
        // starts with (both are initialBlockId), and the mark, if it is not
        // taken off, leaves a first bullet with no • until the next edit.
        animations: false,
        uploadFile,
        resolveFileUrl,
        links,
        // BlockNote's quote shortcuts, all but > and a space (see quotes.ts).
        disableExtensions: DISABLED_EXTENSIONS,
        extensions: [
          japaneseLists,
          safeMediaUrls,
          quoteShortcuts,
          listKeys(),
          toggles(),
          stuckToggles,
          dragHandle,
          selectMedia(),
          mediaKeys(),
          blockSelect(),
          linesAbove(),
          linesBelow(),
          imeCommit(),
          straySelection(),
          noteLinkInput(),
          findInNote(),
          caretAboveKeyboard,
          sideMenuAwayOnInput(),
        ],
        dropCursor: { hooks: { computeDropPosition } },
        // An image Memoca copied alone, pasted back as the block it was; line
        // breaks a page wrote as newlines kept (pasted again, through these);
        // and images that cannot be read (Notion's) marked by a line in their place.
        pasteHandler: ({ event, editor: pasting, defaultPasteHandler }) =>
          pasteLink(event, pasting as unknown as BlockNoteEditor) ||
          pasteOwnImage(event, pasting as unknown as BlockNoteEditor) ||
          pasteKeepingLineBreaks(event, pasting as unknown as BlockNoteEditor) ||
          pasteMarkingUnreadableImages(event, pasting as unknown as BlockNoteEditor) ||
          defaultPasteHandler(),
      }),
    [doc, me?.name, uploadFile, resolveFileUrl, links],
  );

  const editor = useCreateBlockNote(options, [doc]);
  /** Each template, for the / menu: put where the caret is. Not this note itself. */
  const templateItems = async () => {
    const templates = (await db().notes.where("folderId").equals(TEMPLATES_FOLDER_ID).toArray())
      .filter((note) => isTemplate(note) && note.noteId !== noteId)
      .sort((a, b) => (a.title ?? "").localeCompare(b.title ?? "", "ja"));
    return templates.map((template) => {
      const name = noteName(template.title, template.preview).text;
      return {
        title: name,
        subtext: t.templates.slashSubtext,
        aliases: ["テンプレート", "template", "てんぷれーと"],
        group: t.templates.slashGroup,
        icon: <LayoutTemplate size={18} />,
        onItemClick: () => {
          insertTemplate(editor, noteId, template.noteId).catch((error: unknown) =>
            toast.error(
              error instanceof TemplateUnavailableError
                ? t.templates.unavailable
                : "テンプレートを使えませんでした。",
            ),
          );
        },
      };
    });
  };
  const mediaSelected = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const { selection } = current.prosemirrorState;
      if (!(selection instanceof NodeSelection)) return false;
      const { node } = selection;
      return MEDIA.has(node.type.name) || MEDIA.has(node.firstChild?.type.name ?? "");
    },
  });
  // As Memoca's own parts take it: they need none of the columns' types.
  const plain = editor as unknown as BlockNoteEditor;
  useEffect(() => {
    editorRef.current = plain;
  }, [plain]);
  const plainCopyQuestion = useRelockCopies({
    client,
    noteId,
    editor: plain,
    locked,
    enabled: !readOnly,
    allowance,
  });
  const loadImage = useCallback(
    async (url: string) => {
      const id = idFromRef(url);
      if (id) return loadAttachmentBlob(client, id, { forLocked: latest.current.locked ? "now" : "no" });
      return (await fetch(url)).blob();
    },
    [client],
  );
  usePlainTextCopy(plain, loadImage);
  // Enter in the title: down into the note's first line (a new one above an
  // image the note starts with).
  useEffect(
    () =>
      onTitleEnter(noteId, () => {
        const view = editor.prosemirrorView;
        if (!view?.editable) return false;
        view.dispatch(fromTitle(view.state));
        view.focus();
        return true;
      }),
    [editor, noteId],
  );

  return (
    <ImageCrop editor={plain} noteId={noteId} editable={!readOnly}>
      {/* A file kept encrypted that nobody here put in the note: asked first. */}
      <PlainCopyQuestionBar question={plainCopyQuestion} />
      {/* ⌘F: finding in the note, over its top as it scrolls. */}
      <FindBar editor={plain} />
      <BlockNoteView
        editor={editor}
        editable={!readOnly}
        theme={resolvedTheme === "dark" ? "dark" : "light"}
        className="memoca-editor min-h-[50vh] py-4"
        data-locked={locked ? "true" : undefined}
        // Which note a copy or a paste is made in (carried-files).
        data-memoca-note={noteId}
        formattingToolbar={false}
        slashMenu={false}
        sideMenu={false}
        emojiPicker={false}
      >
        {/* BlockNote's + and handle, with 複製 and コピー in the handle's menu. */}
        <SideMenuController sideMenu={MemocaSideMenu} />
        {/* BlockNote's / menu, with 二列 and 三列 among its basic blocks, and
            a heading, a list or a toggle made of the line it is typed in
            (see slash-turn-line). Not in a table's cells, as BlockNote's own
            is not. */}
        <SuggestionMenuController
          triggerCharacter="/"
          shouldOpen={slashMenuOpens}
          getItems={async (query) =>
            filterSuggestionItems(
              // After a word, those that make the line something else alone (see itemsForSlash).
              itemsForSlash(plain, query, [
                // Found by their readings too (/みだし), as typed with the input method on.
                ...withReadings(
                  combineByGroup(
                    turningLines(plain, getDefaultReactSlashMenuItems(editor)),
                    getMultiColumnSlashMenuItems(editor),
                  ),
                ),
                noteLinkSlashItem(plain),
                ...(await templateItems()),
              ]),
              query,
            )
          }
        />
        {/* BlockNote's emoji menu (":" and a word), at a word's start only. */}
        <GridSuggestionMenuController triggerCharacter=":" columns={10} minQueryLength={2} shouldOpen={atWordStart} />
        {/* BlockNote's own toolbar, with トリミング added for images. */}
        {/* The floating one only, on a phone too: BlockNote's own for a phone
            (from 0.55) is pinned above the keyboard, where Memoca's block bar
            (MobileBlockToolbar) is, and covered it. */}
        <DesktopFormattingToolbarController
          formattingToolbar={MemocaFormattingToolbar}
          floatingUIOptions={mediaSelected ? OVER_MEDIA : undefined}
        />
        {/* [[: the notes to link to (see note-links). */}
        <NoteLinkMenu editor={plain} noteId={noteId} />
        <ToolbarOnImageTap />
        {/* An image double-clicked (tapped twice), over the whole window. */}
        <ImageViewerOnDoubleClick locked={locked} />
        <MobileBlockToolbar />
      </BlockNoteView>
    </ImageCrop>
  );
}
