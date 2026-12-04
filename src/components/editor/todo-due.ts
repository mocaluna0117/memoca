import { type ExtensionOptions, createExtension } from "@blocknote/core";
import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { uuidv4 } from "uuidv7";
import type * as Y from "yjs";
import {
  BUCKETS,
  BUCKET_LABEL,
  type Bucket,
  TODO_DUE,
  bucketOf,
  dayOf,
  dueOf,
  formatDue,
  readDue,
} from "@/lib/quick/todo-due";

/** Asked for an item's due to be picked: its block id, and where its button is on screen. */
export type OnPick = (id: string, at: DOMRect) => void;

/**
 * What the Todo's dues are, the time they are read at (for 今日 and 期限切れ),
 * who picks one, and what a heading's + does (see addUnder).
 */
type DueState = {
  dues: ReadonlyMap<string, string>;
  now: number;
  onPick: OnPick;
  onAdd: (bucket: Bucket) => void;
};

export const todoDueKey = new PluginKey<DueState>("memocaTodoDue");

/**
 * A meta asking the Todo to put its items in order of their dues: as a due
 * is set (once its picker is put away, not while it is open beside the
 * item), not as anything is typed.
 */
export const TODO_SORT = "memocaTodoSort";

/**
 * The list put in order of its dues, as they are in `map` now (told with
 * it: the map's own telling comes a moment after its change).
 */
export function sortTodo(view: EditorView, map: Y.Map<string>): void {
  const dues = new Map(Object.entries(map.toJSON() as Record<string, string>));
  view.dispatch(view.state.tr.setMeta(todoDueKey, { dues }).setMeta(TODO_SORT, true));
}

/** Each item's due by its block id, as the Todo's editor has them now: none without the plugin. */
export const duesIn = (state: EditorState): ReadonlyMap<string, string> | undefined =>
  todoDueKey.getState(state)?.dues;

/**
 * Enter pressed in an item (todo-only), as the list was then: the new item
 * it makes beside it is given its day (see madeBeside). Kept a moment, for
 * the change Enter makes, however it makes it (BlockNote's split, or the
 * Todo's own Enter in an item with details or at an item's start).
 */
const entered = new WeakMap<EditorView, { id: string; doc: Node; at: number }>();
const ENTERED_FOR_MS = 1000;

/** Enter pressed in the item of this block id. */
export function enteredIn(view: EditorView, id: string): void {
  entered.set(view, { id, doc: view.state.doc, at: Date.now() });
}

/** The time a new item is given, on the day of the item it was made from: the end of that day. */
export const MADE_AT_TIME = "23:59";

/**
 * The due of an item made by Enter in one due on `day`: that day, at its
 * end; today's end for one made from an item already late, which was born
 * late (red, under 期限切れ) otherwise.
 */
export function madeDue(day: Date, now: Date): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return dueOf(day < today ? today : day, MADE_AT_TIME);
}

/** The list's items, as its blocks are, in order. */
function itemsOf(doc: Node): { id: string; node: Node }[] {
  const found: { id: string; node: Node }[] = [];
  doc.firstChild?.forEach((node) => {
    const id = node.attrs.id as string | undefined;
    if (id) found.push({ id, node });
  });
  return found;
}

/**
 * The item Enter made beside the item it was pressed in (after it, or, at
 * its start, above it), not there before: its id, or null where there is
 * no one such (the item gone, or Enter made none).
 */
export function madeBeside(before: Node, now: Node, from: string): string | null {
  const was = new Set(itemsOf(before).map((item) => item.id));
  const list = itemsOf(now);
  const at = list.findIndex((item) => item.id === from);
  if (at < 0) return null;
  const made = [list[at - 1], list[at + 1]].filter(
    (item): item is { id: string; node: Node } => item !== undefined && !was.has(item.id) && !isChecked(item.node),
  );
  return made.length === 1 ? made[0]!.id : null;
}

/** How often the headings are read again, while the Todo is on screen: 今日 becomes 期限切れ. */
const EVERY_MS = 60_000;

/** A heading's + pressed with a word being written: how often, and how many times, it looks again for the word to be in. */
const ADD_EVERY_MS = 50;
const ADD_TRIES = 20;

const CALENDAR =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/></svg>';

const isChecked = (container: Node) =>
  container.firstChild?.type.name === "checkListItem" && container.firstChild.attrs.checked === true;

/** The button at an item's right: its due, to change, or (none yet) a calendar, to give it one. */
function dueButton(id: string, label: string, kind: Bucket | "done" | "add", onPick: OnPick) {
  return () => {
    const button = document.createElement("button");
    button.type = "button";
    button.contentEditable = "false";
    button.className = `todo-due todo-due-${kind}`;
    button.dataset.todoDue = id;
    if (label) {
      button.textContent = label;
      button.setAttribute("aria-label", `期日 ${label}（変える）`);
    } else {
      button.innerHTML = CALENDAR;
      button.setAttribute("aria-label", "期日を付ける");
    }
    // The caret stays where it is, and the keyboard up.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      onPick(id, button.getBoundingClientRect());
    });
    return button;
  };
}

const PLUS =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';

/** A heading's +, at its line's right: a new item under it (see addUnder). */
function addButton(bucket: Bucket, onAdd: (bucket: Bucket) => void) {
  return (view: EditorView) => {
    const button = document.createElement("button");
    button.type = "button";
    button.contentEditable = "false";
    button.className = "todo-add";
    button.dataset.todoAdd = bucket;
    button.innerHTML = PLUS;
    button.setAttribute("aria-label", `${BUCKET_LABEL[bucket]}に追加`);
    // The editor keeps the focus (and a phone its keyboard) for the new
    // item. But a word still being written is ended by the press, as by a
    // press on any line, rather than left open as the caret goes on.
    button.addEventListener("mousedown", (event) => {
      if (!view.composing) event.preventDefault();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      onAdd(bucket);
    });
    return button;
  };
}

/**
 * A heading with no item under it (see emptyAt): its words, and its +, on
 * a line of their own between the items. Its words drawn as the other
 * headings' are (globals.css), not text the caret goes into with ↓ and ↑.
 */
function emptyHeading(bucket: Bucket, onAdd: (bucket: Bucket) => void) {
  return (view: EditorView) => {
    const line = document.createElement("div");
    line.className = `todo-empty-heading todo-empty-${bucket}`;
    line.contentEditable = "false";
    line.dataset.todoEmpty = bucket;
    line.dataset.todoGroup = BUCKET_LABEL[bucket];
    line.append(addButton(bucket, onAdd)(view));
    return line;
  };
}

/** Where the caret is, among the list's items: the index of the one it is in (in its details, too). */
function caretIndex(state: EditorState): number {
  const { $from } = state.selection;
  return $from.depth >= 2 ? $from.index(1) : -1;
}

/** An item of the list as it is shown: its due (null for none it can read), whether it is done, and the heading over it. */
type Row = { node: Node; pos: number; id: string; due: string | null; done: boolean; heading: Bucket | null };

/**
 * The list's items, and the headings over the items to do, by their dues
 * (期限切れ, 今日, 明日, 今週, それ以降, 期日なし), once any has one. An item
 * not where its due would put it (one just written, under one with a due)
 * goes under the heading above it, rather than one of its own, until the
 * list is put in order.
 */
function rowsOf(doc: Node, dues: ReadonlyMap<string, string>, now: Date): Row[] {
  const rows: Row[] = [];
  doc.firstChild?.forEach((node, offset) => {
    const id = node.attrs.id as string | undefined;
    if (!id) return;
    const due = dues.get(id) ?? null;
    rows.push({ node, pos: 1 + offset, id, due: readDue(due) ? due : null, done: isChecked(node), heading: null });
  });
  if (!rows.some((row) => !row.done && row.due)) return rows;
  // Each item's heading, by its due; and the soonest of those after it, to
  // tell one not where its due would put it.
  const ranks = rows.map((row) => (row.done ? Number.POSITIVE_INFINITY : BUCKETS.indexOf(bucketOf(row.due, now))));
  const soonestAfter = ranks.map(() => Number.POSITIVE_INFINITY);
  for (let at = rows.length - 2; at >= 0; at -= 1) soonestAfter[at] = Math.min(ranks[at + 1]!, soonestAfter[at + 1]!);
  let shown = -1;
  for (const [index, row] of rows.entries()) {
    const rank = ranks[index]!;
    // Before one due sooner: not in place yet, under the heading above it.
    if (!row.done && rank <= soonestAfter[index]! && rank > shown) {
      shown = rank;
      row.heading = BUCKETS[rank]!;
    }
  }
  return rows;
}

/** The headings shown with no item under them, so that one can be added there all the same. */
const SHOWN_EMPTY = ["today", "tomorrow", "week"] as const satisfies readonly Bucket[];

/**
 * The day an item added under an empty heading is given (at its end, see
 * madeDue): today, tomorrow, or, under 今週, its last, Sunday ("by the end
 * of the week"). Null for 今週 on a Saturday or a Sunday, with no day of
 * its own left in the week (Sunday is 明日, or 今日).
 */
function emptyDay(bucket: Bucket, now: Date): Date | null {
  const after = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const day =
    bucket === "today" ? after(0) : bucket === "tomorrow" ? after(1) : bucket === "week" ? after((7 - now.getDay()) % 7) : null;
  return day && bucketOf(dayOf(day), now) === bucket ? day : null;
}

/**
 * Where a heading of SHOWN_EMPTY goes with no item under it, so that one
 * can be added there all the same: while there are headings (an item to
 * do has a due) and none is it, in its place among them, after the items
 * under those before it (at the top, with none), before those under the
 * next, or the done. The place in the list (between its items), or null
 * where it is not shown.
 */
function emptyAt(doc: Node, rows: Row[], bucket: Bucket, now: Date): number | null {
  if (!(SHOWN_EMPTY as readonly Bucket[]).includes(bucket) || !emptyDay(bucket, now)) return null;
  if (!rows.some((row) => row.heading) || rows.some((row) => row.heading === bucket)) return null;
  const rank = BUCKETS.indexOf(bucket);
  const next = rows.find((row) => row.done || (row.heading !== null && BUCKETS.indexOf(row.heading) > rank));
  return next ? next.pos : 1 + doc.firstChild!.content.size;
}

/**
 * What a heading's + does: a new, empty item at the foot of those under it
 * (after the last one's details), the caret in it, given the due Enter at
 * the end of that last one gives an item it makes (madeDue): 今日's or
 * 明日's day, or, under 今週 or それ以降, the day of the last item there of
 * it; none under 期日なし. Under 今日, 明日 or 今週 with no item (see
 * emptyAt), the first there, at the end of today, tomorrow or this week. Where the last is an empty one already (no
 * details, under its own heading), the caret goes into it, and no other is
 * made. The change, and the due to set (with the change's id), or null where
 * there is no such heading, or it is 期限切れ (an item is not made late).
 */
export function addUnder(
  state: EditorState,
  bucket: Bucket,
  now: Date,
): { tr: Transaction; due: { id: string; due: string } | null } | null {
  const own = todoDueKey.getState(state);
  if (!own || bucket === "overdue") return null;
  const shownAt = new Date(own.now);
  const rows = rowsOf(state.doc, own.dues, shownAt);
  /** An empty item put in at `at`, the caret in it, given `due`. */
  const make = (at: number, due: string | null) => {
    const id = uuidv4();
    const { schema } = state;
    const item = schema.nodes.blockContainer!.create({ id }, schema.nodes.checkListItem!.create({ checked: false }));
    const tr = state.tr.insert(at, item);
    tr.setSelection(TextSelection.create(tr.doc, at + 2)).scrollIntoView();
    // Shown with its due at once, not a moment after (as the map tells it).
    if (due) tr.setMeta(todoDueKey, { dues: new Map([...own.dues, [id, due]]) });
    return { tr, due: due ? { id, due } : null };
  };
  const start = rows.findIndex((row) => row.heading === bucket);
  if (start < 0) {
    const at = emptyAt(state.doc, rows, bucket, shownAt);
    const day = emptyDay(bucket, now);
    return at === null || !day ? null : make(at, madeDue(day, now));
  }
  let end = start + 1;
  while (end < rows.length && !rows[end]!.heading && !rows[end]!.done) end += 1;
  const under = rows.slice(start, end);
  const last = under.at(-1)!;
  const tr = state.tr;
  if (last.node.childCount === 1 && last.node.firstChild!.content.size === 0 && bucketOf(last.due, shownAt) === bucket) {
    return { tr: tr.setSelection(TextSelection.create(state.doc, last.pos + 2)).scrollIntoView(), due: null };
  }
  const dated = [...under].reverse().find((row) => bucketOf(row.due, shownAt) === bucket);
  const day = bucket === "none" ? null : readDue(dated?.due)?.day;
  return make(last.pos + last.node.nodeSize, day ? madeDue(day, now) : null);
}

/**
 * The Todo's dues on screen: at each item's right, its due ("11/13(金)
 * 23:59"), red when it is late and orange today, or, on the caret's item
 * and one the pointer is over, a calendar to give it one; and over the
 * items to do, headings by their dues (see rowsOf), each but 期限切れ with
 * a + at its right, to add an item under it; 今日's, 明日's and 今週's
 * with no item under them too (see emptyAt).
 */
function decorate(state: EditorState): DecorationSet {
  const own = todoDueKey.getState(state);
  if (!own || !state.doc.firstChild) return DecorationSet.empty;
  const now = new Date(own.now);
  const caret = caretIndex(state);
  const items = rowsOf(state.doc, own.dues, now);
  const decorations: Decoration[] = [];
  for (const bucket of SHOWN_EMPTY) {
    const at = emptyAt(state.doc, items, bucket, now);
    if (at === null) continue;
    decorations.push(
      Decoration.widget(at, emptyHeading(bucket, own.onAdd), {
        // Two or three at one place: in the headings' order.
        side: BUCKETS.indexOf(bucket) - BUCKETS.length,
        key: `empty:${bucket}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    );
  }
  for (const [index, item] of items.entries()) {
    const end = item.pos + item.node.nodeSize;
    const classes: string[] = [];
    const attrs: Record<string, string> = {};
    if (item.heading) {
      const bucket = item.heading;
      attrs["data-todo-group"] = BUCKET_LABEL[bucket];
      classes.push("todo-group", `todo-group-${bucket}`);
      // Lifted onto the heading's line, over the item (globals.css).
      if (bucket !== "overdue") {
        decorations.push(
          Decoration.widget(item.pos + 1, addButton(bucket, own.onAdd), {
            side: -1,
            key: `add:${item.id}:${bucket}`,
            ignoreSelection: true,
            stopEvent: () => true,
          }),
        );
      }
    }
    if (index === caret && !item.done) classes.push("todo-caret");
    if (item.due) classes.push(readDue(item.due)!.time ? "todo-has-time" : "todo-has-due");
    if (classes.length > 0) decorations.push(Decoration.node(item.pos, end, { ...attrs, class: classes.join(" ") }));
    if (!item.due && item.done) continue;
    const label = item.due ? formatDue(item.due, now) : "";
    const kind = item.due ? (item.done ? "done" : bucketOf(item.due, now)) : "add";
    decorations.push(
      Decoration.widget(item.pos + 1, dueButton(item.id, label, kind, own.onPick), {
        side: -1,
        key: `due:${item.id}:${kind}:${label}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    );
  }
  return DecorationSet.create(state.doc, decorations);
}

/**
 * The Todo's dues (lib/quick/todo-due), kept in `map` (the Todo's own
 * document's, by block id) and shown by the items they are of; `onPick`
 * opens the picker for one. The map's changes, this device's and another's,
 * are shown as they come.
 */
export const todoDue = createExtension(({ editor, options }: ExtensionOptions<{ map: Y.Map<string>; onPick: OnPick }>) => {
  const { map, onPick } = options;
  const read = () => new Map(Object.entries(map.toJSON() as Record<string, string>));
  const set = (id: string, due: string) => {
    const give = () => map.set(id, due);
    if (map.doc) map.doc.transact(give, TODO_DUE);
    else give();
  };
  /**
   * A heading's +: an item made under it, its due given, ready to type
   * into. With a word still being written (the press has ended it), once
   * the word is in, where it was written.
   */
  const onAdd = (bucket: Bucket, tries = 0) => {
    const current = editor.prosemirrorView;
    if (current?.composing) {
      if (tries < ADD_TRIES) setTimeout(() => onAdd(bucket, tries + 1), ADD_EVERY_MS);
      return;
    }
    const made = current && addUnder(current.state, bucket, new Date());
    if (!current || !made) return;
    if (made.due) set(made.due.id, made.due.due);
    current.dispatch(made.tr);
    current.focus();
  };
  return {
    key: "memocaTodoDue",
    mount: ({ signal }) => {
      const view = () => editor.prosemirrorView;
      const tell = (meta: Partial<DueState>) => {
        const current = view();
        if (current && !signal.aborted) current.dispatch(current.state.tr.setMeta(todoDueKey, meta));
      };
      // After the change (Yjs's own, as another device's comes in), not in it.
      let due: ReturnType<typeof setTimeout> | null = null;
      const changed = () => {
        if (due) return;
        due = setTimeout(() => {
          due = null;
          tell({ dues: read() });
        }, 0);
      };
      map.observe(changed);
      const again = () => {
        if (document.visibilityState === "visible") tell({ now: Date.now() });
      };
      const timer = setInterval(again, EVERY_MS);
      document.addEventListener("visibilitychange", again);
      signal.addEventListener("abort", () => {
        map.unobserve(changed);
        if (due) clearTimeout(due);
        clearInterval(timer);
        document.removeEventListener("visibilitychange", again);
      });
    },
    prosemirrorPlugins: [
      new Plugin<DueState>({
        key: todoDueKey,
        state: {
          init: () => ({ dues: read(), now: Date.now(), onPick, onAdd }),
          apply: (tr, value) => {
            const meta = tr.getMeta(todoDueKey) as Partial<DueState> | undefined;
            return meta ? { ...value, ...meta } : value;
          },
        },
        props: { decorations: (state) => decorate(state) },
        // An item made by Enter in one with a due: that day's, at its end
        // (23:59), so it stays under the heading it was made under (今日,
        // 明日…) once the list is put in order, not going to 期日なし.
        view: () => ({
          update: (current) => {
            const last = entered.get(current);
            if (!last || current.state.doc === last.doc) return;
            if (Date.now() - last.at > ENTERED_FOR_MS) {
              entered.delete(current);
              return;
            }
            const made = madeBeside(last.doc, current.state.doc, last.id);
            if (!made) return;
            entered.delete(current);
            const source = itemsOf(current.state.doc).find((item) => item.id === last.id);
            const due = readDue(map.get(last.id));
            if (!source || isChecked(source.node) || !due || map.has(made)) return;
            set(made, madeDue(due.day, new Date()));
          },
        }),
      }),
    ],
  };
});
