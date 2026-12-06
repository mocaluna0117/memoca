import { describe, expect, test } from "vitest";
import { forCallback } from "@/lib/auth/next";
import { errorReturn, signInError } from "@/lib/auth/sign-in-errors";

describe("what the sign-in page says of a sign-in that came back with an error", () => {
  test("turned down on Google's page, or started too long ago: said so", () => {
    expect(signInError("access_denied")).toBe("Google でのログインが取り消されました。");
    for (const code of ["state_not_found", "state_mismatch", "please_restart_the_process"]) {
      expect(signInError(code)).toBe(
        "ログインの手続きが途中で切れました。もう一度ログインしてください。",
      );
    }
  });

  test("any other code, or words put in a link: only the page's own words", () => {
    for (const code of [
      "invalid_code",
      "サポートに電話してください 0120-000-000",
      "__proto__",
      "constructor",
      "toString",
    ]) {
      expect(signInError(code)).toBe("ログインできませんでした。もう一度お試しください。");
    }
  });

  test("no error, or one given twice: nothing said", () => {
    expect(signInError(undefined)).toBeNull();
    expect(signInError("")).toBeNull();
    expect(signInError(["access_denied", "x"])).toBeNull();
  });
});

describe("the page a sign-in comes back to should it fail", () => {
  test("the page it started from, as a callback, without the error it came back with before", () => {
    expect(
      errorReturn({
        pathname: "/sign-in",
        search: "?next=%2Fapp%3Fn%3Dabc&error=access_denied&error_description=x",
      }),
    ).toBe(forCallback("/sign-in?next=%2Fapp%3Fn%3Dabc"));
    expect(errorReturn({ pathname: "/sign-in", search: "?error=state_not_found" })).toBe(
      "/sign-in",
    );
    const state = "A".repeat(43);
    expect(
      errorReturn({
        pathname: "/desktop/sign-in",
        search: `?state=${state}&challenge=${state}&error=access_denied`,
      }),
    ).toBe(`/desktop/sign-in?state=${state}&challenge=${state}`);
  });
});
