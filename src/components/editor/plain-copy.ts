"use client";

import { type BlockNoteEditor, selectedFragmentToHTML } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { useEffect, useRef } from "react";
import {
  asFile,
  asPng,
  imagesAlone,
  isWebKit,
  putImageOnClipboard,
  printOf,
  rememberImageCopy,
  stitch,
} from "@/components/editor/copy-image";
import { htmlForOtherApps } from "@/components/editor/html-for-other-apps";
import { clipboardFor, copyRange, cutRange, isOpenOnScreen } from "@/components/editor/toggles";
import {
  blockSelectKey,
  chosenRange,
  removeChosen,
  writeBlocks,
} from "@/components/editor/block-select";
import { deleteSelectionIn } from "@/components/editor/todo-only";
import { forThisSystem, plainTextBetween, plainTextOf } from "@/lib/plain-text";

/**
 * Whether the page's selection ends in something not to be edited (an
 * image's caption, say): a copy BlockNote leaves to the browser, and so
 * does Memoca.
 */
function inUneditable(): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let node: globalThis.Node | null = selection.focusNode; node; node = node.parentElement) {
    if (node instanceof HTMLElement && node.getAttribute("contenteditable") === "false")
      return true;
  }
  return false;
}

/**
 * Copying or cutting from a note gives apps that take plain text the text as
 * it reads (src/lib/plain-text.ts), in place of the Markdown BlockNote puts
 * there. What a note or a rich-text app pastes, BlockNote's HTML, is as
 * BlockNote writes it, but for the colours it writes inline (colors.ts):
 * pasted into Gmail, text taken from a page in dark mode came out white on
 * black, or grey; and for its mark of an empty line, which Gmail drew as
 * "OBJ" (html-for-other-apps.ts).
 *
 * The copy is written here, on its way down, before the editor sees it,
 * each format once, and kept from BlockNote: an HTML written over BlockNote's
 * afterwards did not reach the Mac desktop app's clipboard. What is still
 * left to BlockNote (images copied alone, in a browser that takes them along)
 * is gone over on the way back up, its text written over. Listened for on
 * the document: the editor's view is made after this component's first
 * render, and may be made again.
 *
 * Images copied alone are put on the clipboard as images, for other apps to
 * paste, and known again when pasted back into Memoca (see copy-image.ts):
 * one as it is; several as files of their own from the desktop shell, and
 * joined into one from a browser, which puts no more than one there.
 *
 * A copy or cut of all of a closed toggle's line takes what is hidden inside
 * it too (see copyRange in toggles.ts): written here in full, BlockNote's
 * HTML included, and kept from the editor, which would take the line alone.
 */
export function usePlainTextCopy(
  editor: BlockNoteEditor,
  /** An image's bytes, by its url: for images copied alone (see copy-image.ts). */
  loadImage?: (url: string) => Promise<Blob>,
) {
  const imageOf = useRef(loadImage);
  useEffect(() => {
    imageOf.current = loadImage;
  }, [loadImage]);
  useEffect(() => {
    let text: string | null = null;
    // Every copy and cut counts, in the note or not: an image made ready for
    // the clipboard after a later one has been made is not put there.
    let copies = 0;
    // The editor's element, where it is shown: none before it is, or after
    // (its view is then not to be touched).
    const inEditor = (event: Event) => {
      const shown = editor.domElement;
      return shown && event.target instanceof Node && shown.contains(event.target)
        ? editor.prosemirrorView
        : null;
    };
    const read = (event: Event) => {
      copies += 1;
      const view = inEditor(event);
      text = null;
      if (!view) return;
      // A selection made all at once (⌘A) may not have reached the editor
      // yet: without it, the editor leaves the copy to the browser, which
      // puts a blank line between every two blocks and drops list marks.
      // forceFlush first: flush alone waits while an input method is still
      // composing. Both are ProseMirror's own, not part of its public API.
      const observer = (
        view as unknown as { domObserver?: { forceFlush?: () => void; flush?: () => void } }
      ).domObserver;
      observer?.forceFlush?.();
      observer?.flush?.();
      const { selection, doc } = view.state;
      // Blocks chosen whole (block-select.ts): written as blocks, and cut so.
      const chosen = blockSelectKey.getState(view.state);
      const blocks = chosen ? chosenRange(doc, chosen) : null;
      const data = (event as ClipboardEvent).clipboardData;
      if (blocks && data) {
        writeBlocks(editor, view, blocks, data);
        event.preventDefault();
        event.stopPropagation();
        if (event.type === "cut" && view.editable) removeChosen(editor, view);
        return;
      }
      if (selection.empty) return;
      const toggle =
        selection instanceof TextSelection
          ? copyRange(doc, selection.from, selection.to, (block) => isOpenOnScreen(view, block))
          : null;
      const clipboard = (event as ClipboardEvent).clipboardData;
      if (toggle && clipboard) {
        const { clipboardHTML, externalHTML } = clipboardFor(editor, view, toggle);
        clipboard.clearData();
        clipboard.setData("blocknote/html", clipboardHTML);
        clipboard.setData("text/html", externalHTML);
        clipboard.setData(
          "text/plain",
          forThisSystem(plainTextBetween(doc, toggle.from, toggle.to)),
        );
        event.preventDefault();
        event.stopPropagation();
        if (event.type === "cut" && view.editable) view.dispatch(cutRange(view.state, toggle));
        return;
      }
      text = plainTextOf(doc, selection);
      // Images alone: the images themselves, for other apps, and the blocks
      // as Memoca copies them, to be pasted back as those.
      const images = event.type === "copy" ? imagesAlone(doc, selection) : null;
      const load = imageOf.current;
      if (images && load) {
        const { clipboardHTML } = selectedFragmentToHTML(view, editor);
        const mine = copies;
        const current = () => mine === copies && document.hasFocus();
        const copyFiles = images.length > 1 ? window.memocaShell?.copyImages : undefined;
        if (copyFiles) {
          // The shell writes the clipboard itself, once they are read: over
          // what the copy wrote, as the browser's own write would be.
          void Promise.all(
            images.map(({ url, name }, index) =>
              load(url).then(async (blob) => ({
                ...(await asFile(blob, name, index)),
                print: printOf(blob),
              })),
            ),
          )
            .then(async (files) => {
              if (!current()) return;
              rememberImageCopy({
                html: clipboardHTML,
                sizes: files.map(({ size }) => size),
                prints: Promise.all(files.map(({ print }) => print)),
              });
              await copyFiles(files.map(({ file }) => file));
            })
            .catch(() => {});
          return;
        }
        const image = Promise.all(images.map(({ url }) => load(url)))
          .then((blobs) => (blobs.length === 1 ? asPng(blobs[0]!) : stitch(blobs)))
          .then(({ png, width, height }) => {
            if (!current()) throw new Error("overtaken");
            rememberImageCopy({
              html: clipboardHTML,
              sizes: [{ width, height }],
              prints: printOf(png).then((print) => [print]),
            });
            return png;
          });
        if (isWebKit()) {
          // WebKit refuses the image once the copy has written the clipboard:
          // the copy writes nothing, and the image is all it puts there.
          event.preventDefault();
          event.stopPropagation();
          text = null;
        }
        putImageOnClipboard(image);
        return;
      }
      // Anything else: written here, each format once, as BlockNote would
      // write it but for the plain text and the HTML for other apps, and
      // kept from BlockNote. Its HTML written over afterwards (in `write`)
      // did not reach the clipboard in the Mac desktop app: WebKit cleans
      // each HTML written (sanitizeMarkup) for the system's clipboard, and
      // there, though the page read the new one back, the system's kept the
      // first, BlockNote's, colours and all (2026-11-30 record).
      if (!data || inUneditable()) return;
      const { clipboardHTML, externalHTML } = selectedFragmentToHTML(view, editor);
      data.clearData();
      data.setData("blocknote/html", clipboardHTML);
      data.setData("text/html", htmlForOtherApps(externalHTML));
      data.setData("text/plain", forThisSystem(text));
      text = null;
      event.preventDefault();
      event.stopPropagation();
      // Cut as the editor deletes a selection: the Todo's, item by item (todo-only).
      if (event.type === "cut" && view.editable) view.dispatch(deleteSelectionIn(view.state));
    };
    const write = (event: ClipboardEvent) => {
      // The editor wrote the clipboard (and so stopped the browser's own copy).
      // Empty too: an image alone gives no text, where BlockNote wrote Markdown for it.
      if (text !== null && event.defaultPrevented) {
        event.clipboardData?.setData("text/plain", forThisSystem(text));
      }
      // Its HTML for other apps, without the colours it wrote inline
      // (colors.ts), nor its mark of an empty line (html-for-other-apps.ts).
      if (event.defaultPrevented && inEditor(event)) {
        const html = event.clipboardData?.getData("text/html");
        if (html) {
          const plain = htmlForOtherApps(html);
          if (plain !== html) event.clipboardData?.setData("text/html", plain);
        }
      }
      text = null;
    };
    // Blocks dragged out (by their handle, or an image chosen): BlockNote
    // writes their HTML itself, as it is. Other apps are given it as a copy
    // gives it them. Known by BlockNote's own type, which a drag of anything
    // else does not have; done twice, the second time changes nothing.
    const dragged = (event: DragEvent) => {
      const data = event.dataTransfer;
      if (!data?.types.includes("blocknote/html")) return;
      const html = data.getData("text/html");
      if (!html) return;
      const plain = htmlForOtherApps(html);
      if (plain !== html) data.setData("text/html", plain);
    };
    for (const kind of ["copy", "cut"] as const) {
      document.addEventListener(kind, read, true);
      document.addEventListener(kind, write);
    }
    document.addEventListener("dragstart", dragged);
    return () => {
      for (const kind of ["copy", "cut"] as const) {
        document.removeEventListener(kind, read, true);
        document.removeEventListener(kind, write);
      }
      document.removeEventListener("dragstart", dragged);
    };
  }, [editor]);
}
