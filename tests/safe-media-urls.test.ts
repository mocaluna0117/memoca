import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { withMultiColumn } from "@blocknote/xl-multi-column";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { ySyncPluginKey } from "y-prosemirror";
import { pasteKeepingLineBreaks } from "@/components/editor/paste-line-breaks";
import { safeMediaUrl, safeMediaUrls } from "@/components/editor/safe-media-urls";
import { pasteMarkingUnreadableImages } from "@/components/editor/unreadable-images";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn() }) }));

class FakeDataTransfer {
  private data = new Map<string, string>();
  files = [] as unknown as FileList;
  items = [] as unknown as DataTransferItemList;
  dropEffect = "copy";
  effectAllowed = "all";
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
afterAll(() => {
  globals.DataTransfer = before.DataTransfer;
  globals.ClipboardEvent = before.ClipboardEvent;
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

/**
 * A note's editor with this check and the note's paste chain. BlockNote's
 * own file block stands for memocaFileBlock, which has the same parse
 * (fileParse) but cannot be drawn by a headless editor.
 */
function noteEditor() {
  const editor = BlockNoteEditor.create({
    schema: BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs } }),
    extensions: [safeMediaUrls],
    pasteHandler: ({ event, editor: pasting, defaultPasteHandler }) =>
      pasteKeepingLineBreaks(event, pasting as unknown as BlockNoteEditor) ||
      pasteMarkingUnreadableImages(event, pasting as unknown as BlockNoteEditor) ||
      defaultPasteHandler(),
  }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
  editor.setTextCursorPosition(editor.document[0]!, "start");
  cleanups.push(() => {
    editor.unmount();
    host.remove();
  });
  return editor;
}

/** A note's editor with its columns (as schema.ts), where a drop on a block's edge makes them. */
function columnsEditor() {
  const editor = BlockNoteEditor.create({
    schema: withMultiColumn(BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs } })),
    extensions: [safeMediaUrls],
  }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
  editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "買い物リスト" }]);
  cleanups.push(() => {
    editor.unmount();
    host.remove();
  });
  return editor;
}

/**
 * Drops a page's `html` at x on the first block, 100 px wide (jsdom has no
 * layout: where the pointer is, and the block's box, are given).
 */
function drop(editor: BlockNoteEditor, html: string, x: number) {
  const view = editor.prosemirrorView!;
  vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: 3, inside: 2 });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0,
    right: 100,
    width: 100,
    top: 0,
    bottom: 20,
    height: 20,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  const data = new FakeDataTransfer();
  data.setData("text/html", html);
  data.setData("text/plain", "x");
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: data },
    clientX: { value: x },
    clientY: { value: 10 },
  });
  view.dom.dispatchEvent(event);
}

function paste(editor: BlockNoteEditor, types: Record<string, string>) {
  const data = new FakeDataTransfer();
  for (const [type, value] of Object.entries(types)) data.setData(type, value);
  editor.prosemirrorView!.dom.dispatchEvent(
    new FakeClipboardEvent("paste", {
      clipboardData: data as unknown as DataTransfer,
      bubbles: true,
      cancelable: true,
    }),
  );
}

type Blocks = BlockNoteEditor["document"];
const urls = (editor: BlockNoteEditor) =>
  editor.document.flatMap(function inBlock(block: Blocks[number]): string[] {
    const own = ["image", "video", "audio", "file"].includes(block.type)
      ? [(block.props as { url: string }).url]
      : [];
    return [...own, ...block.children.flatMap(inBlock)];
  });

describe("the URL a file block may keep", () => {
  test("Memoca's own files, the web, the page's own copies and whole pictures, clips and sound", () => {
    for (const url of [
      "",
      "memoca://att/abc",
      "https://example.com/a.png",
      "http://example.com/a.png",
      "blob:https://memoca-app.vercel.app/1",
      "data:image/png;base64,AAAA",
      "data:video/mp4;base64,AAAA",
    ]) {
      expect(safeMediaUrl(url), url).toBe(true);
    }
  });

  test("not a script, nor another scheme a page could put there", () => {
    for (const url of [
      "javascript:alert(1)",
      " JavaScript:alert(1)",
      "vbscript:x",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ms-msdt:/id",
      "not a url",
    ]) {
      expect(safeMediaUrl(url), url).toBe(false);
    }
  });
});

describe("a file block pasted in", () => {
  test("from a page's embed of a script keeps no URL", () => {
    const editor = noteEditor();
    paste(editor, { "text/html": `<embed src="javascript:alert(1)">` });
    expect(urls(editor)).toEqual([""]);
  });

  test("dressed as Memoca's own copy keeps no script URL either", () => {
    const editor = noteEditor();
    paste(editor, {
      "blocknote/html": `<div data-content-type="video" data-url="javascript:alert(1)"></div><div data-content-type="image" data-url="https://example.com/a.png"></div>`,
      "text/html": "<p>x</p>",
    });
    expect(urls(editor)).toEqual(["", "https://example.com/a.png"]);
  });

  test("of a picture on the web keeps it", () => {
    const editor = noteEditor();
    paste(editor, { "text/html": `<img src="https://example.com/a.png">` });
    expect(urls(editor)).toEqual(["https://example.com/a.png"]);
  });
});

describe("a file block brought in any other way", () => {
  const PAGE_HTML =
    '<div data-content-type="image" data-url="javascript:alert(1)" data-show-preview="false"></div>' +
    '<embed src="javascript:alert(2)">';

  test("dropped on a block's edge, where the columns put it in place, keeps no script URL", () => {
    const editor = columnsEditor();
    drop(editor, PAGE_HTML, 5);
    expect(editor.document.map((block) => block.type)).toContain("columnList");
    expect(urls(editor).length).toBeGreaterThan(0);
    expect(urls(editor).every((url) => url === "")).toBe(true);
  });

  test("dropped in the middle of a block keeps none either", () => {
    const editor = columnsEditor();
    drop(editor, PAGE_HTML, 50);
    expect(urls(editor).length).toBeGreaterThan(0);
    expect(urls(editor).every((url) => url === "")).toBe(true);
  });

  test("put in by the editor's own calls, or given a URL by them, keeps none", () => {
    const editor = noteEditor();
    editor.insertBlocks(
      [
        { type: "video", props: { url: "javascript:alert(1)" } },
        { type: "image", props: { url: "https://example.com/a.png" } },
      ],
      editor.document[0]!,
      "after",
    );
    expect(urls(editor)).toEqual(["", "https://example.com/a.png"]);
    const image = editor.document.find((block) => block.type === "image")!;
    editor.updateBlock(image, { props: { url: "javascript:alert(2)" } } as never);
    expect(urls(editor)).toEqual(["", ""]);
  });

  test("but not with the document's syncing: a note merely opened is not changed", () => {
    const editor = noteEditor();
    editor.transact((tr) => {
      tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
      editor.insertBlocks(
        [{ type: "image", props: { url: "javascript:alert(1)" } }],
        editor.document[0]!,
        "after",
      );
    });
    expect(urls(editor)).toEqual(["javascript:alert(1)"]);
  });
});
