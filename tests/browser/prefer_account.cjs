// The Usage page's choice of account for new sessions (SPEC SESSION-17), at 1280 and 390 px: the row under the Claude
// meters says where new sessions start; pressing "2 h" for work makes it say work is the user's choice until a time,
// and the hover card in the header says the same; "Back to the usual order" clears it. Nothing is wider than the
// window, and the header's usage card has no line explaining the bars (feedback 297).
// Of two choices made in a row, the first slow to reach Cockpit, the later one stays (CODEX-194).
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check, saves the row at each width as prefer-<width>.png in
// the work folder, and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/prefer_account.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const PYTHON = path.join(path.resolve(__dirname, "..", ".."), ".venv", "bin", "python");
// Cockpit's first count of the live transcripts, before the page shows the limits.
const COUNTED_MS = 30 * 60e3;

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-prefer-"));
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    browser = await chromium.launch({ executablePath: CHROMIUM });
    const pageErrors = [];
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 600 });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(`${info.origin}/usage`);
      await page.waitForSelector(".prefer", { timeout: COUNTED_MS });
      // The copy of the live database may hold a choice already.
      if (await page.getByRole("button", { name: "Back to the usual order" }).count()) {
        await page.getByRole("button", { name: "Back to the usual order" }).click();
        await page.waitForFunction(() => /usual order/.test(document.querySelector(".prefer-status").textContent), null, { timeout: 30e3 }).catch(() => {});
      }
      const status = () => page.locator(".prefer-status").textContent();
      check(`${width} px: the row says where new sessions start`, /^New sessions start on \w+, by the usual order\.$/.test(await status()), await status());
      await page.getByRole("group", { name: "Prefer work for" }).getByRole("button", { name: "2 h" }).click();
      await page.waitForFunction(() => /your choice/.test(document.querySelector(".prefer-status").textContent), null, { timeout: 30e3 }).catch(() => {});
      check(`${width} px: after 2 h for work, work is the choice until a time`,
        /^New sessions start on work, your choice until \d\d:\d\d \(in (1 h 59 min|2 h)\)\.$/.test(await status()), await status());
      await page.locator(".prefer").screenshot({ path: path.join(work, `prefer-${width}.png`) });
      check(`${width} px: nothing wider than the window`,
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0, "overflow");
      if (width === 1280) {
        await page.goto(`${info.origin}/`);
        await page.locator(".usage.accts").hover();
        const card = await page.locator(".tip.tip-card").textContent({ timeout: 30e3 }).catch(() => "");
        check("the header's card names the choice", /New sessions start here, your choice until \d\d:\d\d/.test(card), card);
        check("the header's card has no line explaining the bars", !/Bars fill/.test(card), card);
        await page.goto(`${info.origin}/usage`);
        await page.waitForSelector(".prefer", { timeout: COUNTED_MS });
      }
      await page.getByRole("button", { name: "Back to the usual order" }).click();
      await page.waitForFunction(() => /usual order/.test(document.querySelector(".prefer-status").textContent), null, { timeout: 30e3 }).catch(() => {});
      check(`${width} px: back to the usual order`, /by the usual order/.test(await status()), await status());
      if (width === 1280) {
        // Two choices in a row, the first slow to reach Cockpit: the later one is what stays (CODEX-194).
        let slowed = false;
        await page.route("**/api/accounts/prefer", async (route) => {
          if (slowed) return route.fallback();
          slowed = true;
          await sleep(1500);
          await route.fallback();
        });
        await page.getByRole("group", { name: "Prefer work for" }).getByRole("button", { name: "2 h" }).click();
        await page.getByRole("group", { name: "Prefer personal for" }).getByRole("button", { name: "30 min" }).click();
        // The later choice waits behind the first, in no outbox yet, so leaving asks first (CODE-3 round 1).
        const asks = await page.evaluate(() => {
          const leaving = new Event("beforeunload", { cancelable: true });
          dispatchEvent(leaving);
          return leaving.defaultPrevented;
        });
        check(`${width} px: leaving while the later choice waits asks first`, asks, "leaving did not ask");
        await sleep(5000);
        check(`${width} px: of two choices made in a row, the later one stays`, /^New sessions start on personal, your choice/.test(await status()), await status());
        await page.unroute("**/api/accounts/prefer");
        await page.getByRole("button", { name: "Back to the usual order" }).click();
        await page.waitForFunction(() => /usual order/.test(document.querySelector(".prefer-status").textContent), null, { timeout: 30e3 }).catch(() => {});
      }
      await context.close();
    }
    check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok);
  console.error(`${results.length - failed.length}/${results.length} checks passed; work dir ${work}`);
  process.exitCode = failed.length ? 1 : 0;
}

// The harness's cookie file, once it is written and the server answers.
async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const end = Date.now() + 60e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`serve_preview.py exited with ${server.exitCode}`);
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      const up = await fetch(`${info.origin}/healthz`).then((response) => response.ok, () => false);
      if (up) return info;
    }
    await sleep(200);
  }
  throw new Error("serve_preview.py did not come up within 60 s");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
