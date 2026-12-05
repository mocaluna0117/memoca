import { afterEach, describe, expect, test, vi } from "vitest";
import { createAuth } from "./auth";

/** One of better-auth's plugins as this deployment sets it up, if it does. */
const plugin = (id: string) =>
  createAuth({} as never).options.plugins?.find((found: { id: string }) => found.id === id) as
    { options?: unknown } | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
});

test("an account is deleted only by the app (users.deleteAccount), never by Better Auth's /delete-user", () => {
  // That one took the sign-in alone, leaving the notes, files and the app's row behind for good.
  expect(createAuth({} as never).options.user?.deleteUser?.enabled).not.toBe(true);
});

describe("signing the desktop shell in", () => {
  test("is off unless the deployment turns it on", () => {
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "");
    expect(plugin("memoca-desktop-sign-in")).toBeUndefined();
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "1");
    expect(plugin("memoca-desktop-sign-in")).toBeUndefined();
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "true");
    expect(plugin("memoca-desktop-sign-in")).toBeDefined();
  });

  test("hands the browser's own session to nobody: the one-time token plugin is gone", () => {
    vi.stubEnv("ALLOW_DESKTOP_SIGN_IN", "true");
    expect(plugin("one-time-token")).toBeUndefined();
  });
});
