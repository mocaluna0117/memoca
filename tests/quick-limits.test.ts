import { afterEach, describe, expect, test } from "vitest";
import { QUICK_LIMITS, boundLimit, quickLimit, setQuickLimit } from "@/lib/quick/limits";

afterEach(() => {
  localStorage.removeItem(QUICK_LIMITS.images.key);
  localStorage.removeItem(QUICK_LIMITS.tabs.key);
});

describe("the quick note's limits on this device", () => {
  test("at first: 50 images in one quick note, 30 tabs", () => {
    expect(quickLimit("images")).toBe(50);
    expect(quickLimit("tabs")).toBe(30);
  });

  test("set, kept within their bounds: images 1 to 100, tabs 2 to 100", () => {
    expect(setQuickLimit("images", 80)).toBe(80);
    expect(quickLimit("images")).toBe(80);
    expect(setQuickLimit("images", 1000)).toBe(100);
    expect(setQuickLimit("images", 0)).toBe(1);
    expect(setQuickLimit("tabs", 1)).toBe(2);
    expect(setQuickLimit("tabs", "45")).toBe(45);
    expect(quickLimit("tabs")).toBe(45);
    expect(boundLimit("tabs", 12.6)).toBe(13);
  });

  test("anything else kept there is read as within the bounds, or as at first", () => {
    localStorage.setItem(QUICK_LIMITS.images.key, "多い");
    expect(quickLimit("images")).toBe(50);
    localStorage.setItem(QUICK_LIMITS.images.key, "-5");
    expect(quickLimit("images")).toBe(1);
    localStorage.setItem(QUICK_LIMITS.tabs.key, "99999");
    expect(quickLimit("tabs")).toBe(100);
    expect(setQuickLimit("images", Number.NaN)).toBe(50);
  });
});
