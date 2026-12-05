import { describe, expect, test } from "vitest";
import { isOwnStorage } from "@/lib/media/media-cache";

const OWN = "https://happy-otter-123.convex.cloud";
const at = (address: string) => new URL(address);

describe("what the service worker keeps of stored files", () => {
  test("the app's own deployment's, at either of its addresses", () => {
    expect(isOwnStorage(at(`${OWN}/api/storage/abc`), OWN)).toBe(true);
    expect(isOwnStorage(at("https://happy-otter-123.convex.site/files/abc"), OWN)).toBe(true);
  });

  test("not another deployment's, nor a look-alike address", () => {
    for (const address of [
      "https://someone-else-456.convex.cloud/api/storage/abc",
      "https://happy-otter-123.convex.cloud.example.com/api/storage/abc",
      "http://happy-otter-123.convex.cloud/api/storage/abc",
      "https://example.com/api/storage/abc",
    ]) {
      expect(isOwnStorage(at(address), OWN), address).toBe(false);
    }
  });

  test("a build not told its deployment keeps any Convex one's, as before", () => {
    expect(isOwnStorage(at("https://someone-else-456.convex.cloud/api/storage/abc"), "")).toBe(
      true,
    );
    expect(isOwnStorage(at("https://example.com/api/storage/abc"), "")).toBe(false);
  });
});
