"use client";

import { useEffect } from "react";
import { consentToBrought, noteCopiedFrom, refsIn } from "@/lib/vault/plain-consent";

/** The attribute every note's editor carries its note's id in. */
export const NOTE_ATTRIBUTE = "data-memoca-note";

/** The note whose editor an event happened in, if any. */
export function noteOf(target: EventTarget | null): string | null {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return element?.closest(`[${NOTE_ATTRIBUTE}]`)?.getAttribute(NOTE_ATTRIBUTE) ?? null;
}

let users = 0;
let stop: (() => void) | null = null;

/**
 * Notes, for every editor in this window, where each copy, cut or drag was
 * made, and lets a note something is pasted or dropped into have plaintext
 * copies of the files it brought from a locked note (see plain-consent's
 * consentToBrought). On the window, before the editors' own handlers, some
 * of which stop the event from going further.
 */
export function watchCarriedFiles(): () => void {
  users += 1;
  if (users === 1) {
    const taken = (event: Event) => {
      void noteCopiedFrom(noteOf(event.target)).catch(() => {});
    };
    const brought = (event: Event) => {
      const noteId = noteOf(event.target);
      if (!noteId) return;
      const data =
        event.type === "paste"
          ? (event as ClipboardEvent).clipboardData
          : (event as DragEvent).dataTransfer;
      const ids = refsIn(data);
      if (ids.length > 0) void consentToBrought(noteId, ids).catch(() => {});
    };
    const takes = ["copy", "cut", "dragstart"] as const;
    const brings = ["paste", "drop"] as const;
    for (const type of takes) window.addEventListener(type, taken, true);
    for (const type of brings) window.addEventListener(type, brought, true);
    stop = () => {
      for (const type of takes) window.removeEventListener(type, taken, true);
      for (const type of brings) window.removeEventListener(type, brought, true);
    };
  }
  return () => {
    users -= 1;
    if (users === 0) {
      stop?.();
      stop = null;
    }
  };
}

/** For an editor of notes: see {@link watchCarriedFiles}. Its root has to carry {@link NOTE_ATTRIBUTE}. */
export function useCarriedFiles(): void {
  useEffect(() => watchCarriedFiles(), []);
}
