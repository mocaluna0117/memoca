// The quick note opened from the phone's bottom bar, and left again (its
// 戻る, and the browser's back): how long each takes, and the requests to our server it
// waits for. Opening is split in two: until the address is /quick (the
// server's answer, for a move the router makes) and from then until the
// field takes typing (the page drawn). --latency=500 makes every request to
// the server wait that long, as from Japan to Vercel's function in iad1;
// --slow=4, the CPU that many times slower. 3 rounds, medians.
//
//   UX_BASE=http://localhost:3100 node scripts/ux-explore/quick-moves.mjs [--latency=500] [--slow=4] [--rounds=3]
import { chromium, devices } from "@playwright/test";
import { BASE, openApp, signUp } from "./lib.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.replace(/^--/, "").split("=");
    return [key, value ?? "1"];
  }),
);
const LATENCY = Number(args.latency ?? 0);
const ROUNDS = Number(args.rounds ?? 3);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const browser = await chromium.launch();
const context = await browser.newContext({ ...devices["Pixel 7"], locale: "ja-JP" });
const page = await context.newPage();
await signUp(page);
await openApp(page);
// Again, with the service worker in charge, as in the installed app.
await openApp(page);

// Every request to our own server (not Convex, nor the build's files).
let log = [];
let delayed = 0;
page.on("request", (request) => {
  const url = new URL(request.url());
  if (url.origin === new URL(BASE).origin && !url.pathname.startsWith("/_next/static")) {
    log.push(`${request.method()} ${url.pathname}${url.search.slice(0, 30)}${request.headers()["rsc"] ? " [RSC]" : ""}`);
  }
});
if (LATENCY) {
  await context.route(`${BASE}/**`, async (route) => {
    if (!new URL(route.request().url()).pathname.startsWith("/_next/static")) {
      delayed += 1;
      await new Promise((resolve) => setTimeout(resolve, LATENCY));
    }
    await route.continue();
  });
}
if (args.slow) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(args.slow) });
}

const bar = page.locator("nav[data-mobile-nav]");
const notes = () => page.getByRole("heading", { name: "すべてのメモ" }).first().waitFor({ timeout: 30_000 });
const typable = () =>
  page.waitForFunction(
    () => {
      const field = document.querySelector('[aria-label="即席メモ"]');
      return field instanceof HTMLElement && field.isContentEditable;
    },
    null,
    { timeout: 30_000 },
  );
const atQuick = () => page.waitForFunction(() => location.pathname === "/quick", null, { timeout: 30_000, polling: 10 });

const times = { open: [], address: [], drawn: [], close: [], back: [] };
const seen = { open: [], close: [], back: [] };

async function round(record) {
  // Opened from the bar.
  log = [];
  delayed = 0;
  let started = Date.now();
  await bar.getByRole("link", { name: "即席メモ" }).click();
  await atQuick();
  const address = Date.now() - started;
  await typable();
  const open = Date.now() - started;
  await page.waitForTimeout(500);
  if (record) {
    times.open.push(open);
    times.address.push(address);
    times.drawn.push(open - address);
    seen.open.push(`${log.length} (delayed ${delayed}): ${log.join(", ")}`);
  }
  // Left by its 戻る.
  log = [];
  delayed = 0;
  started = Date.now();
  await page.getByRole("main").getByRole("button", { name: "戻る", exact: true }).first().click();
  await notes();
  if (record) times.close.push(Date.now() - started);
  await page.waitForTimeout(500);
  if (record) seen.close.push(`${log.length} (delayed ${delayed}): ${log.join(", ")}`);
  // Opened again, and left by the browser's back.
  await bar.getByRole("link", { name: "即席メモ" }).click();
  await typable();
  await page.waitForTimeout(500);
  log = [];
  delayed = 0;
  started = Date.now();
  await page.goBack();
  await notes();
  if (record) times.back.push(Date.now() - started);
  await page.waitForTimeout(500);
  if (record) seen.back.push(`${log.length} (delayed ${delayed}): ${log.join(", ")}`);
}

// Once for the code to be here, as in an app opened before.
await round(false);
for (let index = 0; index < ROUNDS; index += 1) await round(true);

console.log(`latency ${LATENCY} ms, CPU ×${args.slow ?? 1}, ${ROUNDS} rounds (medians, ms)`);
console.log(`  bar → 即席メモ: ${median(times.open)} (address ${median(times.address)} + drawn ${median(times.drawn)})  all: ${times.open.join(", ")}`);
console.log(`  戻る → メモ:     ${median(times.close)}  all: ${times.close.join(", ")}`);
console.log(`  back → メモ:     ${median(times.back)}  all: ${times.back.join(", ")}`);
console.log(`  requests, open:  ${seen.open.at(-1)}`);
console.log(`  requests, close: ${seen.close.at(-1)}`);
console.log(`  requests, back:  ${seen.back.at(-1)}`);
await browser.close();
