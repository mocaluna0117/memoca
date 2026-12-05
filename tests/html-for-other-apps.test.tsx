import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, test } from "vitest";
import { writeBlocks } from "@/components/editor/block-select";
import { htmlForOtherApps, withoutEmptyLineMarks } from "@/components/editor/html-for-other-apps";
import { usePlainTextCopy } from "@/components/editor/plain-copy";
import { SCHEMA } from "@/components/editor/schema";
import { clipboardFor } from "@/components/editor/toggles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** BlockNote's mark of an empty line, which Gmail drew as "OBJ". */
const MARK = "￼";

describe("links and file addresses, in HTML copied out of a note", () => {
  test("an image shown as a link copies out without a script it links to", () => {
    const editor = BlockNoteEditor.create({ schema: SCHEMA });
    const html = editor.blocksToHTMLLossy([
      {
        type: "image",
        props: { url: "javascript:alert(1)", showPreview: false, name: "請求書.pdf" },
      },
    ] as never);
    // BlockNote's own writes the URL as it is.
    expect(html).toContain('href="javascript:alert(1)"');
    const out = htmlForOtherApps(html);
    expect(out).not.toContain("javascript:");
    expect(out).toContain("請求書.pdf");
  });

  test("the links a note may have, and its files, kept as they are", () => {
    const html =
      '<p><a href="https://example.com/a">a</a> <a href="mailto:a@example.com">m</a> <a href="tel:0312345678">t</a> <a href="/notes/1">r</a></p>' +
      // A link to another note (lib/note-links).
      '<p><a href="https://memoca-app.vercel.app/app?n=0190">買い物</a></p>' +
      '<img src="memoca://att/x"><img src="data:image/png;base64,AAAA"><video src="blob:https://memoca-app.vercel.app/1"></video>';
    expect(htmlForOtherApps(html)).toBe(html);
  });

  test("a script, or another scheme, taken out of a link or a file address", () => {
    expect(
      htmlForOtherApps(
        '<a href=" JavaScript:alert(1)">x</a><a href="java\tscript:alert(1)">y</a><img src="javascript:alert(1)">' +
          '<a href="data:text/html,x">d</a><a href="ms-msdt:/id">m</a><embed src="file:///etc/passwd">' +
          '<div data-url="javascript:alert(1)"></div><div data-url="https://example.com/a.png"></div>',
      ),
    ).toBe(
      '<a>x</a><a>y</a><img><a>d</a><a>m</a><embed><div></div><div data-url="https://example.com/a.png"></div>',
    );
  });
});

describe("an empty line, in HTML copied out of a note", () => {
  test("written as other apps write one", () => {
    expect(withoutEmptyLineMarks(`<p>a</p><p>${MARK}</p><p>b</p>`)).toBe(
      "<p>a</p><p><br></p><p>b</p>",
    );
    expect(withoutEmptyLineMarks(`<h2>${MARK}</h2><ul><li><p>${MARK}</p></li></ul>`)).toBe(
      "<h2><br></h2><ul><li><p><br></p></li></ul>",
    );
  });

  test("the mark in a line with text: taken out, the text kept", () => {
    expect(withoutEmptyLineMarks(`<p>a${MARK}b</p>`)).toBe("<p>ab</p>");
    expect(withoutEmptyLineMarks(`<p><b>a</b>${MARK}</p>`)).toBe("<p><b>a</b></p>");
  });

  test("none: left as it is", () => {
    const html = '<p style="text-align: left">牛乳</p>';
    expect(withoutEmptyLineMarks(html)).toBe(html);
  });

  test("colours gone too", () => {
    expect(htmlForOtherApps(`<p style="color: rgb(204, 204, 204)">a</p><p>${MARK}</p>`)).toBe(
      "<p>a</p><p><br></p>",
    );
  });
});

function Hook({ editor }: { editor: BlockNoteEditor }) {
  usePlainTextCopy(editor);
  return null;
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

/** A note as the quick note held the mail: an empty first line, then the lines pasted from a dark page. */
function mounted() {
  const editor = BlockNoteEditor.create({ schema: SCHEMA }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
  editor.replaceBlocks(editor.document, [
    { type: "paragraph", content: "" },
    {
      type: "paragraph",
      props: { textColor: "rgb(204, 204, 204)" },
      content: "エリクソン・ジャパン株式会社",
    },
    { type: "paragraph", content: "" },
    {
      type: "paragraph",
      props: { textColor: "rgb(204, 204, 204)" },
      content: "お世話になっております。",
    },
  ] as never);
  return { editor, view: editor.prosemirrorView!, host };
}

/** A clipboard, as a copy event has one. */
function clipboard() {
  const data = new Map<string, string>();
  return {
    data,
    transfer: {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      clearData: () => data.clear(),
    } as unknown as DataTransfer,
  };
}

/** What a note shows, a line each, pasted into. */
function pastedBack(html: string): string[] {
  if (typeof ClipboardEvent === "undefined") {
    (globalThis as { ClipboardEvent?: unknown }).ClipboardEvent = class extends Event {
      clipboardData = null;
    };
  }
  const editor = BlockNoteEditor.create({ schema: SCHEMA }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
  editor.setTextCursorPosition(editor.document[0]!, "start");
  editor.pasteHTML(html);
  const lines = editor.document.map((block) =>
    ((block.content as { text?: string }[] | undefined) ?? [])
      .map((part) => part.text ?? "")
      .join(""),
  );
  editor.unmount();
  host.remove();
  return lines;
}

test("a copy of lines with empty ones between goes to Gmail with no OBJ, and comes back into a note as it was", async () => {
  const { editor, view, host } = mounted();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  await act(async () => root.render(createElement(Hook, { editor })));
  cleanup = () => {
    act(() => root.unmount());
    editor.unmount();
    host.remove();
    box.remove();
  };
  // All of it, as ⌘A selects it.
  view.dispatch(
    view.state.tr.setSelection(
      TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1),
    ),
  );

  const { data, transfer } = clipboard();
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: transfer });
  view.dom.dispatchEvent(event);

  const html = data.get("text/html") ?? "";
  expect(html).toContain("エリクソン・ジャパン株式会社");
  expect(html).not.toContain(MARK);
  expect(html).toContain("<p><br></p>");
  expect(pastedBack(html)).toEqual([
    "",
    "エリクソン・ジャパン株式会社",
    "",
    "お世話になっております。",
  ]);
});

test("copied as a closed toggle's line or as blocks chosen whole: no OBJ either", () => {
  const { editor, view, host } = mounted();
  cleanup = () => {
    editor.unmount();
    host.remove();
  };
  const range = { from: 0, to: view.state.doc.content.size };

  // A closed toggle's line copies through this (plain-copy.ts), as blocks chosen do.
  expect(clipboardFor(editor, view, range).externalHTML).not.toContain(MARK);

  const { data, transfer } = clipboard();
  writeBlocks(editor, view, range, transfer);
  const html = data.get("text/html") ?? "";
  expect(html).toContain("お世話になっております。");
  expect(html).not.toContain(MARK);
  expect(html).toContain("<p><br></p>");
});

/** A clipboard that keeps every write, in order. */
function countingClipboard() {
  const writes: [string, string][] = [];
  const data = new Map<string, string>();
  return {
    writes,
    data,
    transfer: {
      setData: (type: string, value: string) => {
        writes.push([type, value]);
        data.set(type, value);
      },
      getData: (type: string) => data.get(type) ?? "",
      clearData: () => data.clear(),
    } as unknown as DataTransfer,
  };
}

test("a copy writes each format once, before BlockNote: its HTML, colours and all, is never written to be written over", async () => {
  const { editor, view, host } = mounted();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  await act(async () => root.render(createElement(Hook, { editor })));
  cleanup = () => {
    act(() => root.unmount());
    editor.unmount();
    host.remove();
    box.remove();
  };
  view.dispatch(
    view.state.tr.setSelection(
      TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1),
    ),
  );

  const { writes, transfer } = countingClipboard();
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: transfer });
  view.dom.dispatchEvent(event);

  expect(event.defaultPrevented).toBe(true);
  expect(writes.map(([type]) => type)).toEqual(["blocknote/html", "text/html", "text/plain"]);
  const html = writes.find(([type]) => type === "text/html")![1];
  expect(html).not.toMatch(/color/);
  expect(html).toContain("<p><br></p>");
  // Memoca's own, for a note to paste: as BlockNote writes it, colours kept.
  expect(writes[0]![1]).toContain('data-text-color="rgb(204, 204, 204)"');
  expect(writes.find(([type]) => type === "text/plain")![1]).toBe(
    "\nエリクソン・ジャパン株式会社\n\nお世話になっております。",
  );
});

test("a cut writes as a copy does, and takes what was selected", async () => {
  const { editor, view, host } = mounted();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  await act(async () => root.render(createElement(Hook, { editor })));
  cleanup = () => {
    act(() => root.unmount());
    editor.unmount();
    host.remove();
    box.remove();
  };
  // The second line's text.
  let from = 0;
  view.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === "エリクソン・ジャパン株式会社") from = pos;
  });
  const to = from + "エリクソン・ジャパン株式会社".length;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));

  const { writes, transfer } = countingClipboard();
  const event = new Event("cut", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: transfer });
  view.dom.dispatchEvent(event);

  expect(writes.filter(([type]) => type === "text/html")).toHaveLength(1);
  expect(writes.find(([type]) => type === "text/plain")![1]).toBe("エリクソン・ジャパン株式会社");
  expect(
    editor.document.map((block) =>
      (block.content as { text?: string }[]).map((part) => part.text).join(""),
    ),
  ).not.toContain("エリクソン・ジャパン株式会社");
});
