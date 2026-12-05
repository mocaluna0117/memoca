import { withoutColors } from "@/components/editor/colors";
import { safeLinkUrl, safeMediaUrl } from "@/components/editor/safe-media-urls";

/*
 * BlockNote writes an empty line, copied out of a note, as one holding
 * U+FFFC (its EMPTY_BLOCK_PLACEHOLDER), for another BlockNote to read back
 * as an empty line. Every other app draws that character: pasted into Gmail,
 * an empty line came out as a box reading "OBJ" (2026-11-29).
 */
const EMPTY_LINE_MARK = "￼";

/**
 * HTML copied out of a note, an empty line as other apps write one
 * (`<p><br></p>`, which Memoca, pasted into, reads back as an empty line
 * too), and no U+FFFC anywhere else in its text.
 */
export function withoutEmptyLineMarks(html: string): string {
  if (!html.includes(EMPTY_LINE_MARK)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
  let changed = false;
  for (const text of texts) {
    if (!text.data.includes(EMPTY_LINE_MARK)) continue;
    changed = true;
    const rest = text.data.split(EMPTY_LINE_MARK).join("");
    if (rest) text.data = rest;
    else if (text.parentNode?.childNodes.length === 1)
      text.replaceWith(document.createElement("br"));
    else text.remove();
  }
  return changed ? template.innerHTML : html;
}

/** The attributes of HTML copied out that hold a URL, and what each may hold. */
const URL_ATTRIBUTES: [string, (url: string) => boolean][] = [
  ["href", safeLinkUrl],
  ["src", safeMediaUrl],
  // A file block's, which another BlockNote reads back.
  ["data-url", safeMediaUrl],
];

/**
 * HTML copied out of a note with no link or file address that is not safe:
 * an image, a clip or sound shown as a link (BlockNote writes one so when
 * its preview is off) links to its URL as it is, whatever was put there.
 */
export function withoutUnsafeUrls(html: string): string {
  if (!/(?:href|src|data-url)\s*=/i.test(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  let changed = false;
  for (const element of template.content.querySelectorAll("[href], [src], [data-url]")) {
    for (const [name, safe] of URL_ATTRIBUTES) {
      const url = element.getAttribute(name);
      if (url !== null && !safe(url)) {
        element.removeAttribute(name);
        changed = true;
      }
    }
  }
  return changed ? template.innerHTML : html;
}

/**
 * HTML copied out of a note, as other apps are given it: no colours
 * (colors.ts), its empty lines as they write them, and no link or file
 * address that is not safe.
 */
export function htmlForOtherApps(html: string): string {
  return withoutUnsafeUrls(withoutEmptyLineMarks(withoutColors(html)));
}
