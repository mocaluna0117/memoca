import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { QuickLimits } from "@/components/settings/quick-limits";
import { QUICK_LIMITS, quickLimit } from "@/lib/quick/limits";

describe("the quick note's limits, in the settings page", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(QUICK_LIMITS.images.key);
    localStorage.removeItem(QUICK_LIMITS.tabs.key);
  });

  const fields = () => [...host.querySelectorAll<HTMLInputElement>("input")];
  /** Types into a field as React hears it, then leaves it. */
  const enter = (field: HTMLInputElement, value: string) =>
    act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      field.blur();
    });

  test("shown as they are at first, and kept as typed, within their bounds", async () => {
    await act(async () => root.render(<QuickLimits />));
    const [images, tabs] = fields();
    expect(images!.value).toBe("50");
    expect(tabs!.value).toBe("30");
    expect(host.textContent).toContain("1〜100");

    await enter(images!, "75");
    expect(quickLimit("images")).toBe(75);
    await enter(tabs!, "500");
    expect(quickLimit("tabs")).toBe(100);
    expect(tabs!.value).toBe("100");
    // Left empty: as it was.
    await enter(images!, "");
    expect(quickLimit("images")).toBe(75);
    expect(images!.value).toBe("75");
  });

  test("set in another window meanwhile: shown as it is now", async () => {
    await act(async () => root.render(<QuickLimits />));
    const [images] = fields();
    expect(images!.value).toBe("50");
    await act(async () => {
      localStorage.setItem(QUICK_LIMITS.images.key, "20");
      window.dispatchEvent(new StorageEvent("storage", { key: QUICK_LIMITS.images.key }));
    });
    expect(images!.value).toBe("20");
  });
});
