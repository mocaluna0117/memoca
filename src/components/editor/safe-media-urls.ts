import { createExtension } from "@blocknote/core";
import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, type Transaction } from "prosemirror-state";
import { REF_PREFIX } from "@/lib/media/ref";

/** The blocks that show a file by its URL. */
const MEDIA = new Set(["image", "video", "audio", "file"]);

/**
 * Whether a file block may keep this URL: Memoca's own files, the web, and
 * copies the page made itself (blob:) or was given whole (data:, of a type
 * shown as a picture, a clip or sound). Not a script (javascript:), nor any
 * other scheme a page could have pasted in. None (an empty file block) is
 * fine.
 */
export function safeMediaUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith(REF_PREFIX)) return true;
  if (/^data:(?:image|video|audio)\//i.test(trimmed)) return true;
  try {
    return ["https:", "http:", "blob:"].includes(new URL(trimmed).protocol);
  } catch {
    return false;
  }
}

/** The changes that empty every file block in `doc` whose URL is not safe; null when there are none. */
export function emptyUnsafeMedia(state: EditorState): Transaction | null {
  const unsafe: { pos: number; node: Node }[] = [];
  state.doc.descendants((node, pos) => {
    const url = node.attrs.url;
    if (MEDIA.has(node.type.name) && typeof url === "string" && !safeMediaUrl(url)) {
      unsafe.push({ pos, node });
    }
    return true;
  });
  if (unsafe.length === 0) return null;
  const tr = state.tr;
  for (const { pos, node } of unsafe) tr.setNodeMarkup(pos, undefined, { ...node.attrs, url: "" });
  return tr;
}

/**
 * A file block pasted or dropped in keeps its URL only if it is safe
 * (safeMediaUrl): one from a page (an embed of javascript:…) is kept as an
 * empty file block. Nothing Memoca shows such a URL with runs it; this keeps
 * it out of the note, and out of what is copied from it to other apps.
 */
export const safeMediaUrls = createExtension({
  key: "memocaSafeMediaUrls",
  prosemirrorPlugins: [
    new Plugin({
      appendTransaction: (transactions, _before, after) => {
        const brought = transactions.some((tr) => {
          const how = tr.getMeta("uiEvent");
          return tr.docChanged && (how === "paste" || how === "drop");
        });
        return brought ? emptyUnsafeMedia(after) : null;
      },
    }),
  ],
});
