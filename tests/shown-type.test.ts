import { describe, expect, test } from "vitest";
import { shownType } from "@/lib/media/shown-type";

describe("the type a file is shown as", () => {
  test("its own, for what runs no script", () => {
    for (const type of [
      "image/png",
      "video/mp4",
      "audio/mpeg",
      "application/pdf",
      "text/plain; charset=utf-8",
    ]) {
      expect(shownType(type), type).toBe(type);
    }
  });

  test("bytes to download, for anything that could be a page", () => {
    for (const type of [
      "text/html",
      "image/svg+xml",
      "application/xhtml+xml",
      "",
      "text/plain;x,text/html",
      "image/png, text/html",
    ]) {
      expect(shownType(type), type).toBe("application/octet-stream");
    }
  });
});
