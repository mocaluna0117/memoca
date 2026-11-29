import { BlockNoteEditor } from "@blocknote/core";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { pasteLink } from "@/components/editor/paste-link";
import { keepLineBreaks, pasteKeepingLineBreaks } from "@/components/editor/paste-line-breaks";
import { SCHEMA } from "@/components/editor/schema";

/** The style a chat in dark mode copied each paragraph of a mail with (2026-11-29), as it was. */
const STYLE =
  "white-space: pre-wrap; margin-top: 0.1em; margin-bottom: 0.2em; unicode-bidi: plaintext; color: rgb(204, 204, 204); " +
  "font-family: -apple-system, &quot;system-ui&quot;, &quot;Segoe UI&quot;, Roboto, sans-serif; font-size: 13px; " +
  "font-style: normal; font-variant-ligatures: normal; font-variant-caps: normal; font-weight: 400; letter-spacing: normal; " +
  "orphans: 2; text-align: start; text-indent: 0px; text-transform: none; widows: 2; word-spacing: 0px; " +
  "-webkit-text-stroke-width: 0px; text-decoration-thickness: initial; text-decoration-style: initial; text-decoration-color: initial;";

/** A mail as that chat put it on the clipboard: its line breaks newlines, its paragraphs <p>. */
const MAIL =
  `<meta charset='utf-8'><p style="${STYLE}">サンプル株式会社\n山田様</p>` +
  `<p style="${STYLE}">お世話になっております。</p>` +
  `<p style="${STYLE}">――――\n電話：000-0000-0000\nメール：<a href="mailto:taro@example.com" style="color: rgb(55, 148, 255);">taro@example.com</a>\n――――</p>`;

const MAIL_TEXT =
  "サンプル株式会社\n山田様\n\nお世話になっております。\n\n――――\n電話：000-0000-0000\nメール：taro@example.com\n――――";

describe("newlines a page broke lines at, in pasted HTML", () => {
  test("written as <br>, the mail's paragraphs as they were", () => {
    const kept = keepLineBreaks(MAIL);
    expect(kept).toContain("サンプル株式会社<br>山田様</p>");
    expect(kept).toContain("――――<br>電話：000-0000-0000<br>メール：<a");
    expect(kept).toContain("</a><br>――――</p>");
    expect(kept).not.toMatch(/\n/);
  });

  test("text whose page joined its lines, and code: left as they are", () => {
    for (const html of [
      "<p>a\nb</p>",
      '<p style="white-space: normal">a\nb</p>',
      '<div style="white-space: pre-wrap"><span style="white-space: normal">a\nb</span></div>',
      '<pre style="white-space: pre-wrap"><code>const a = 1;\nconst b = 2;</code></pre>',
    ]) {
      expect(keepLineBreaks(html)).toBe(html);
    }
  });

  test("the nearest style says, its longhand too, and Windows' newlines are newlines", () => {
    expect(keepLineBreaks('<div style="white-space: normal"><p style="white-space: pre-line">a\nb</p></div>')).toBe(
      '<div style="white-space: normal"><p style="white-space: pre-line">a<br>b</p></div>',
    );
    expect(keepLineBreaks('<p style="white-space-collapse: preserve-breaks">a\r\nb</p>')).toBe(
      '<p style="white-space-collapse: preserve-breaks">a<br>b</p>',
    );
  });

  test("none at a block's end, nor for the space between blocks", () => {
    expect(keepLineBreaks('<p style="white-space: pre-wrap">a\n</p>')).toBe('<p style="white-space: pre-wrap">a</p>');
    expect(keepLineBreaks('<p style="white-space: pre-wrap">a\n\n</p>')).toBe('<p style="white-space: pre-wrap">a<br></p>');
    expect(keepLineBreaks('<div style="white-space: pre-wrap">\n<p>a\nb</p>\n</div>')).toBe(
      '<div style="white-space: pre-wrap">\n<p>a<br>b</p>\n</div>',
    );
  });
});

/** The clipboard a paste is given. */
class FakeDataTransfer {
  private data = new Map<string, string>();
  files = [] as unknown as FileList;
  get types() {
    return [...this.data.keys()];
  }
  setData(type: string, value: string) {
    this.data.set(type, value);
  }
  getData(type: string) {
    return this.data.get(type) ?? "";
  }
}

class FakeClipboardEvent extends Event {
  clipboardData: DataTransfer | null;
  constructor(type: string, init: EventInit & { clipboardData?: DataTransfer | null } = {}) {
    super(type, init);
    this.clipboardData = init.clipboardData ?? null;
  }
}

const globals = globalThis as { DataTransfer?: unknown; ClipboardEvent?: unknown };
const before = { DataTransfer: globals.DataTransfer, ClipboardEvent: globals.ClipboardEvent };
globals.DataTransfer = FakeDataTransfer;
globals.ClipboardEvent = FakeClipboardEvent;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

afterAll(() => {
  globals.DataTransfer = before.DataTransfer;
  globals.ClipboardEvent = before.ClipboardEvent;
});

/** An editor pasted into as the quick note's is, the caret in an empty line. */
function quickEditor(content: Parameters<BlockNoteEditor["replaceBlocks"]>[1] = [{ type: "paragraph" }]) {
  const editor = BlockNoteEditor.create({
    schema: SCHEMA,
    pasteHandler: ({ event, editor: pasting, defaultPasteHandler }) =>
      pasteLink(event, pasting as unknown as BlockNoteEditor) ||
      pasteKeepingLineBreaks(event, pasting as unknown as BlockNoteEditor) ||
      defaultPasteHandler(),
  }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
  editor.replaceBlocks(editor.document, content as never);
  editor.setTextCursorPosition(editor.document[0]!, "start");
  cleanups.push(() => {
    editor.unmount();
    host.remove();
  });
  return editor;
}

function paste(editor: BlockNoteEditor, types: Record<string, string>) {
  const data = new FakeDataTransfer();
  for (const [type, value] of Object.entries(types)) data.setData(type, value);
  editor.prosemirrorView!.dom.dispatchEvent(
    new FakeClipboardEvent("paste", { clipboardData: data as unknown as DataTransfer, bubbles: true, cancelable: true }),
  );
}

/** Each block, as its type and its text. */
function lines(editor: BlockNoteEditor): string[] {
  return editor.document.map(
    (block) =>
      `${block.type}:${((block.content as { text?: string; content?: { text: string }[] }[] | undefined) ?? [])
        .map((part) => part.text ?? part.content?.map((inner) => inner.text).join("") ?? "")
        .join("")}`,
  );
}

test("a mail pasted from such a chat keeps its line breaks, each paragraph a line", () => {
  const editor = quickEditor();
  paste(editor, { "text/html": MAIL, "text/plain": MAIL_TEXT });
  expect(lines(editor)).toEqual([
    "paragraph:サンプル株式会社\n山田様",
    "paragraph:お世話になっております。",
    "paragraph:――――\n電話：000-0000-0000\nメール：taro@example.com\n――――",
  ]);
});

test("its text Markdown: still pasted as Markdown, as BlockNote would", () => {
  const editor = quickEditor();
  paste(editor, {
    "text/html": `<p style="${STYLE}">- りんご\n- みかん</p>`,
    "text/plain": "- りんご\n- みかん",
  });
  expect(lines(editor).filter((line) => line !== "paragraph:")).toEqual([
    "bulletListItem:りんご",
    "bulletListItem:みかん",
  ]);
});

test("Memoca's own copy, and a paste into a code block: left to BlockNote", () => {
  const editor = quickEditor();
  const own = new FakeDataTransfer();
  own.setData("blocknote/html", "<p>a</p>");
  own.setData("text/html", `<p style="${STYLE}">a\nb</p>`);
  const event = new FakeClipboardEvent("paste", { clipboardData: own as unknown as DataTransfer });
  expect(pasteKeepingLineBreaks(event as unknown as ClipboardEvent, editor)).toBe(false);

  const code = quickEditor([{ type: "codeBlock", content: "" }]);
  const inCode = new FakeDataTransfer();
  inCode.setData("text/html", `<p style="${STYLE}">a\nb</p>`);
  inCode.setData("text/plain", "a\nb");
  const pasted = new FakeClipboardEvent("paste", { clipboardData: inCode as unknown as DataTransfer });
  expect(pasteKeepingLineBreaks(pasted as unknown as ClipboardEvent, code)).toBe(false);
});
