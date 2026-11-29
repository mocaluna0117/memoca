import type { BlockNoteEditor } from "@blocknote/core";

/*
 * A chat or a page that shows text as it was typed (CSS white-space: pre-wrap
 * and the like) copies its line breaks as newline characters in the text,
 * not as <br>: `<p style="white-space: pre-wrap">株式会社\n原子様</p>`.
 * BlockNote reads HTML as a page with no such style would show it, a newline
 * as a space, and a mail pasted from one lost every line break but those
 * between paragraphs (2026-11-29).
 */

/** What a style's white-space may be where a newline breaks the line. */
const KEEPS_NEWLINES = new Set(["pre", "pre-wrap", "pre-line", "break-spaces", "preserve", "preserve-breaks"]);

/** Where text is code, which keeps its newlines as they are (a code block). */
const CODE = "pre, code, textarea";

/** Elements a line of text is in, one under another, not beside. */
const BLOCK =
  /^(address|article|aside|blockquote|body|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)$/i;

const NEWLINE = /\r\n|\r|\n/;

/** The white-space an element's own style gives it (the last said, the longhand's too), if any. */
function whiteSpaceOf(element: Element): string | null {
  let found: string | null = null;
  for (const declaration of (element.getAttribute("style") ?? "").split(";")) {
    const match = /^\s*white-space(?:-collapse)?\s*:\s*([^!]+)/i.exec(declaration);
    if (match) found = match[1]!.trim().toLowerCase();
  }
  return found;
}

/** Whether a newline in this text breaks its line, as the page it came from showed it. */
function breaksLines(text: Text): boolean {
  const parent = text.parentElement;
  if (!parent || parent.closest(CODE)) return false;
  // Space between blocks, as HTML is written, not a line of its own.
  if (!/\S/.test(text.data) && [...parent.children].some((child) => BLOCK.test(child.tagName))) return false;
  for (let element: Element | null = parent; element; element = element.parentElement) {
    const value = whiteSpaceOf(element);
    if (value) return value.split(/\s+/).some((word) => KEEPS_NEWLINES.has(word));
  }
  return false;
}

/** Whether nothing follows this node in the block it is in: a break there makes no line. */
function lastInBlock(node: Node): boolean {
  for (let at: Node | null = node; at?.parentNode; at = at.parentNode) {
    for (let next = at.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType !== Node.TEXT_NODE || next.textContent !== "") return false;
    }
    if (at.parentNode instanceof Element && BLOCK.test(at.parentNode.tagName)) return true;
  }
  return true;
}

/**
 * Pasted HTML with the newlines its page broke lines at written as <br>,
 * which BlockNote keeps as a line break in the line. Code, and text whose
 * page joined its lines, are left as they are. The same HTML if there were none.
 */
export function keepLineBreaks(html: string): string {
  if (!NEWLINE.test(html) || !/white-space/i.test(html)) return html;
  const page = new DOMParser().parseFromString(html, "text/html");
  const walker = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (NEWLINE.test((node as Text).data) && breaksLines(node as Text)) texts.push(node as Text);
  }
  if (texts.length === 0) return html;
  for (const text of texts) {
    const lines = text.data.split(NEWLINE);
    // One at the end of a block shows no line: as a <br> there, BlockNote would make one.
    if (lines.length > 1 && lines.at(-1) === "" && lastInBlock(text)) lines.pop();
    const parts = page.createDocumentFragment();
    lines.forEach((line, index) => {
      if (index > 0) parts.append(page.createElement("br"));
      if (line) parts.append(line);
    });
    text.replaceWith(parts);
  }
  return page.body.innerHTML;
}

/** A paste being put back with its line breaks written as <br>. */
let replaying = false;

/**
 * A paste of HTML from another app whose line breaks are newlines (see
 * above): pasted again, as it would have been, with them written as <br>.
 * The paste is put back on the editor, not pasted here, for BlockNote to
 * take it its own way (as Markdown, if its text is) and Memoca's other
 * handlers theirs. False for any other, left to the next.
 */
export function pasteKeepingLineBreaks(event: ClipboardEvent, editor: BlockNoteEditor): boolean {
  const data = event.clipboardData;
  const view = editor.prosemirrorView;
  if (replaying || !data || !view || data.files.length > 0) return false;
  // Memoca's own copies, and those BlockNote reads otherwise than as HTML.
  if (["blocknote/html", "text/markdown", "vscode-editor-data"].some((type) => data.types.includes(type))) {
    return false;
  }
  // In a code block, BlockNote pastes the text, newlines and all.
  const { $from, $to } = view.state.selection;
  if ($from.parent.type.spec.code && $to.parent.type.spec.code) return false;
  const html = data.getData("text/html");
  if (!html) return false;
  const kept = keepLineBreaks(html);
  if (kept === html) return false;
  const again = new DataTransfer();
  for (const type of data.types) {
    if (type === "Files") continue;
    again.setData(type, type === "text/html" ? kept : data.getData(type));
  }
  replaying = true;
  try {
    view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData: again, bubbles: true, cancelable: true }));
  } finally {
    replaying = false;
  }
  return true;
}
