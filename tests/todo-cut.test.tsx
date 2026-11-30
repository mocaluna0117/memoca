import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import { usePlainTextCopy } from "@/components/editor/plain-copy";
import { todoOnly } from "@/components/editor/todo-only";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Hook({ editor }: { editor: BlockNoteEditor }) {
  usePlainTextCopy(editor);
  return null;
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

const texts = (editor: BlockNoteEditor) =>
  editor.document.map((block) => ((block.content as { text?: string }[]) ?? []).map((run) => run.text ?? "").join(""));

test("a cut over the Todo's items takes what was selected item by item: none joined, each keeping its id", async () => {
  const editor = BlockNoteEditor.create({ extensions: [todoOnly()], trailingBlock: false }) as unknown as BlockNoteEditor;
  const host = document.createElement("div");
  document.body.append(host);
  editor.mount(host);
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
  editor.replaceBlocks(
    editor.document,
    ["牛乳を買う", "卵", "パンを焼く"].map((content) => ({ type: "checkListItem" as const, content })) as never,
  );
  const [first, , last] = editor.document.map((block) => block.id);
  const view = editor.prosemirrorView!;
  // From 牛乳| to パン|.
  let from = 0;
  let to = 0;
  view.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === "牛乳を買う") from = pos + 2;
    if (node.isText && node.text === "パンを焼く") to = pos + 2;
  });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));

  const data = new Map<string, string>();
  const event = new Event("cut", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? "", clearData: () => data.clear() },
  });
  view.dom.dispatchEvent(event);

  expect(data.get("text/plain")).toContain("を買う");
  expect(texts(editor)).toEqual(["牛乳", "を焼く"]);
  expect(editor.document.map((block) => block.id)).toEqual([first, last]);
});
