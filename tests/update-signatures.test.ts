import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// desktop/scripts/update-signatures.mjs, as the Desktop workflow runs it.
// The fixtures were signed with `tauri signer sign` and two keys made for
// them and thrown away: a (whose public key the "apps" hold) and b.
const SCRIPT = join(process.cwd(), "desktop/scripts/update-signatures.mjs");
const FIXTURES = join(process.cwd(), "tests/fixtures/update-signatures");
const MAC = "Memoca_universal.app.tar.gz";
const WINDOWS = "Memoca_1.2.3_x64-setup.exe";
const url = (file: string) =>
  `https://github.com/someone/memoca/releases/download/desktop-v1.2.3/${file}`;

describe("the update's signatures, checked as the apps check them", () => {
  let dir: string;
  const at = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(at(name), "utf8").trim();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "update-signatures-"));
    cpSync(FIXTURES, dir, { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** latest.json as tauri-action makes it: the build's signatures in it. */
  function latest(version = "1.2.3", urls = { mac: url(MAC), windows: url(WINDOWS) }) {
    writeFileSync(
      at("latest.json"),
      JSON.stringify({
        version,
        notes: "",
        platforms: {
          "darwin-aarch64": { url: urls.mac, signature: "build" },
          "darwin-x86_64-app": { url: urls.mac, signature: "build" },
          "windows-x86_64": { url: urls.windows, signature: "build" },
        },
      }),
    );
  }
  const signatures = () =>
    Object.values(
      (JSON.parse(read("latest.json")) as { platforms: Record<string, { signature: string }> })
        .platforms,
    ).map((platform) => platform.signature);

  function run(command: "sign-into" | "check", version = "1.2.3", key = read("a.pub")) {
    try {
      execFileSync(process.execPath, [SCRIPT, command, key, version, at("latest.json"), dir], {
        encoding: "utf8",
        stdio: "pipe",
      });
      return null;
    } catch (error) {
      return String((error as { stderr?: string }).stderr).trim();
    }
  }

  test("sign-into: each platform given the signature of the file it names; check then finds them good", () => {
    latest();
    expect(run("sign-into")).toBeNull();
    expect(signatures()).toEqual([read(`${MAC}.sig`), read(`${MAC}.sig`), read(`${WINDOWS}.sig`)]);
    expect(run("check")).toBeNull();
  });

  test("check: signatures swapped between the files are found", () => {
    latest();
    expect(run("sign-into")).toBeNull();
    const manifest = JSON.parse(read("latest.json"));
    manifest.platforms["windows-x86_64"].signature = read(`${MAC}.sig`);
    writeFileSync(at("latest.json"), JSON.stringify(manifest));
    expect(run("check")).toBe(
      "windows-x86_64 (Memoca_1.2.3_x64-setup.exe): not a signature of this file",
    );
  });

  test("check: the build's own signatures (another key) are not taken", () => {
    latest();
    expect(run("check")).toContain("not a minisign signature");
  });

  const refused: [string, () => string | null, string][] = [
    [
      "signed with another key",
      () => {
        cpSync(at("other-key.sig"), at(`${MAC}.sig`));
        return run("sign-into");
      },
      "darwin-aarch64 (Memoca_universal.app.tar.gz): signed with another key",
    ],
    [
      "signed with no version",
      () => {
        cpSync(at("unversioned.sig"), at(`${MAC}.sig`));
        return run("sign-into");
      },
      "darwin-aarch64 (Memoca_universal.app.tar.gz): not signed for 1.2.3",
    ],
    [
      "signed for another version",
      () => {
        latest("1.2.4");
        return run("sign-into", "1.2.4");
      },
      "darwin-aarch64 (Memoca_universal.app.tar.gz): not signed for 1.2.4",
    ],
    [
      "the file altered",
      () => {
        appendFileSync(at(MAC), "x");
        return run("sign-into");
      },
      "darwin-aarch64 (Memoca_universal.app.tar.gz): not a signature of this file",
    ],
    [
      "the trusted comment altered to say another version",
      () => {
        const text = Buffer.from(read(`${MAC}.sig`), "base64").toString("utf8");
        const altered = text.replace("version:1.2.3", "version:1.2.4");
        writeFileSync(at(`${MAC}.sig`), Buffer.from(altered, "utf8").toString("base64"));
        latest("1.2.4");
        return run("sign-into", "1.2.4");
      },
      "darwin-aarch64 (Memoca_universal.app.tar.gz): trusted comment altered",
    ],
    [
      "latest.json for another version than the tag's",
      () => {
        latest("1.2.4");
        return run("sign-into");
      },
      "latest.json is for 1.2.4, not 1.2.3",
    ],
    [
      "a url naming no plain file",
      () => {
        latest("1.2.3", { mac: url("%2E%2E%2Fa.pub"), windows: url(WINDOWS) });
        return run("sign-into");
      },
      "not a file name: %2E%2E%2Fa.pub",
    ],
    [
      "a key that is not one",
      () => run("sign-into", "1.2.3", "bm90IGEga2V5"),
      "not a minisign public key",
    ],
  ];

  test.each(refused)("refused, with latest.json left as it was: %s", (_, make, why) => {
    latest();
    expect(make()).toContain(why);
    expect(signatures()).toEqual(["build", "build", "build"]);
  });
});
