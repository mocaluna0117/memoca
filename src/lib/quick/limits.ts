"use client";

import { useSyncExternalStore } from "react";

/**
 * How much the quick note takes on this device: images in one quick note,
 * and tabs open at once (the Todo's not counted). Set in the settings, each
 * within its bounds; kept on the device, as the hotkeys and the sidebar's
 * mode are.
 */
export const QUICK_LIMITS = {
  images: { fallback: 50, min: 1, max: 100, key: "memoca:quick-max-images" },
  tabs: { fallback: 30, min: 2, max: 100, key: "memoca:quick-max-tabs" },
} as const;

export type QuickLimit = keyof typeof QUICK_LIMITS;

const listeners = new Set<() => void>();

/** A value as it may be kept: a whole number within the bounds, or the fallback for none at all. */
export function boundLimit(kind: QuickLimit, value: unknown): number {
  const { fallback, min, max } = QUICK_LIMITS[kind];
  const number = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.round(number), min), max);
}

/** The limit as this device keeps it now. */
export function quickLimit(kind: QuickLimit): number {
  try {
    const kept = localStorage.getItem(QUICK_LIMITS[kind].key);
    return kept === null ? QUICK_LIMITS[kind].fallback : boundLimit(kind, kept);
  } catch {
    // Storage refused (a private window, say), or none here at all.
    return QUICK_LIMITS[kind].fallback;
  }
}

/** Keeps a limit on this device, bounded: what was kept. */
export function setQuickLimit(kind: QuickLimit, value: unknown): number {
  const bounded = boundLimit(kind, value);
  try {
    localStorage.setItem(QUICK_LIMITS[kind].key, String(bounded));
  } catch {
    // Refused: it stays as it was.
  }
  for (const listener of listeners) listener();
  return bounded;
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  // Another window of the app set it (the desktop app's two share it).
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** A limit, followed as it is changed here or in another window. */
export function useQuickLimit(kind: QuickLimit): number {
  return useSyncExternalStore(
    subscribe,
    () => quickLimit(kind),
    () => QUICK_LIMITS[kind].fallback,
  );
}
