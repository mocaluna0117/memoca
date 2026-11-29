import { withoutColors } from "@/components/editor/colors";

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
    else if (text.parentNode?.childNodes.length === 1) text.replaceWith(document.createElement("br"));
    else text.remove();
  }
  return changed ? template.innerHTML : html;
}

/**
 * HTML copied out of a note, as other apps are given it: no colours
 * (colors.ts), and its empty lines as they write them.
 */
export function htmlForOtherApps(html: string): string {
  return withoutEmptyLineMarks(withoutColors(html));
}
