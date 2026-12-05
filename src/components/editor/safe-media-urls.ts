import { createExtension } from "@blocknote/core";
import type { Node, Slice } from "prosemirror-model";
import { type EditorState, Plugin, type Transaction } from "prosemirror-state";
import { ySyncPluginKey } from "y-prosemirror";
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

/** The schemes BlockNote lets a link in a note's text have (its isAllowedUri). */
const LINK_SCHEMES = [
  "http:",
  "https:",
  "ftp:",
  "ftps:",
  "mailto:",
  "tel:",
  "callto:",
  "sms:",
  "cid:",
  "xmpp:",
];

/**
 * Whether HTML copied out of a note may link to this URL: one a link in a
 * note's text may have, or a file block may keep. Read as a browser reads
 * an href (a relative one is this site's). Not a script, nor another scheme.
 */
export function safeLinkUrl(url: string): boolean {
  if (safeMediaUrl(url)) return true;
  try {
    return LINK_SCHEMES.includes(new URL(url, "https://memoca.invalid/").protocol);
  } catch {
    return false;
  }
}

const unsafeMedia = (node: Node) => {
  const url = node.attrs.url;
  return MEDIA.has(node.type.name) && typeof url === "string" && !safeMediaUrl(url);
};

/**
 * Whether a step brings a file block with a URL that is not safe into the
 * note: one it puts in (a paste, a drop, blocks replaced), or a URL it sets.
 * Looks only at what the step brings, so typing costs next to nothing.
 */
function bringsUnsafeMedia(step: unknown): boolean {
  const { slice, attr, value } = step as { slice?: Slice; attr?: unknown; value?: unknown };
  if (attr === "url") return typeof value === "string" && !safeMediaUrl(value);
  if (!slice) return false;
  let found = false;
  slice.content.descendants((node) => {
    if (!found && unsafeMedia(node)) found = true;
    return !found;
  });
  return found;
}

/** The changes that empty every file block in `doc` whose URL is not safe; null when there are none. */
export function emptyUnsafeMedia(state: EditorState): Transaction | null {
  const unsafe: { pos: number; node: Node }[] = [];
  state.doc.descendants((node, pos) => {
    if (unsafeMedia(node)) unsafe.push({ pos, node });
    return true;
  });
  if (unsafe.length === 0) return null;
  const tr = state.tr;
  for (const { pos, node } of unsafe) tr.setNodeMarkup(pos, undefined, { ...node.attrs, url: "" });
  return tr;
}

/**
 * A file block brought into the note here keeps its URL only if it is safe
 * (safeMediaUrl): one from a page (an embed of javascript:…), pasted or
 * dropped in, wherever it is dropped (on a block's edge, the columns put it
 * in place), is kept as an empty file block. Nothing Memoca shows such a URL
 * with runs it; this keeps it out of the note, and out of what is copied
 * from it to other apps (which is checked again on the way out: see
 * html-for-other-apps). Not a change that came with the document's syncing,
 * another device's or an undo's: that would be a change made here to a note
 * merely opened.
 */
export const safeMediaUrls = createExtension({
  key: "memocaSafeMediaUrls",
  prosemirrorPlugins: [
    new Plugin({
      appendTransaction: (transactions, _before, after) => {
        const brought = transactions.some(
          (tr) =>
            tr.docChanged &&
            !(tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)
              ?.isChangeOrigin &&
            tr.steps.some(bringsUnsafeMedia),
        );
        return brought ? emptyUnsafeMedia(after) : null;
      },
    }),
  ],
});
