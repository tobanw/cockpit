// An open item row shows its history as compactly as a step card (message of 2026-10-29: "when clicking on a step
// that is not ready, don't show all previous steps, make it at least as compact as a normal step"). Checks, on the
// item with the longest history and no step waiting for the user:
// - the open row shows Earlier folded, with at most two exchanges outside it;
// - opening Earlier shows the rest;
// - at phone width the row has no sideways scroll.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/item_history_compact.cjs [screenshot folder]

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-item-history-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const user = (method, url) => call(info.origin, cookie, method, url);

    // The open item with no step waiting for the user and the most exchanges in its history.
    const state = await user("GET", "/api/state");
    const candidates = state.items.filter((item) => item.open_steps === 0 && !item.archived && item.stage !== "done");
    let pick = null;
    for (const item of candidates) {
      const history = await user("GET", `/api/items/${item.id}/history`);
      if (!pick || history.entries.length > pick.entries) pick = { item, entries: history.entries.length, start: history.start ? 1 : 0 };
    }
    if (!pick || pick.entries < 4) throw new Error(`no stepless item with four exchanges or more (best: ${pick && pick.entries})`);
    console.error(`  item ${pick.item.id} "${pick.item.title}": ${pick.entries} exchanges`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [label, viewport] of [["desktop", { width: 1440, height: 1000 }], ["phone", { width: 390, height: 844 }]]) {
      const context = await browser.newContext({ viewport });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      // All work's rows are on the page from before the sidebar (SPEC VIEW-26), at /classic.
      await page.goto(`${info.origin}/classic`, { waitUntil: "networkidle" });
      await page.locator(`#work .row[data-item="${pick.item.id}"]`).waitFor({ state: "attached", timeout: 60e3 });
      await page.evaluate(([id, group]) => window.openInWork(id, group), [pick.item.id, pick.item.group]);
      const row = page.locator(`.row.open[data-item="${pick.item.id}"]`);
      await row.locator("section.history").waitFor({ timeout: 60e3 });
      await sleep(300);
      const outside = await row.locator("section.history > ol > li.hist-entry").count();
      const fold = row.locator("section.history > ol > li.hist-earlier");
      check(`${label}: two exchanges or fewer outside Earlier`, outside <= 2, `${outside} shown`);
      check(`${label}: Earlier folded`, await fold.count() === 1 && !(await fold.locator("details").first().evaluate((el) => el.open)), "no closed Earlier");
      if (shots) await row.screenshot({ path: path.join(shots, `item-history-${label}.png`) });
      await fold.locator("summary").first().click();
      const inside = await fold.locator("li.hist-entry").count();
      check(`${label}: Earlier holds the rest`, outside + inside === pick.entries + pick.start, `${outside} + ${inside} of ${pick.entries} and ${pick.start} start line`);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${label}: no sideways scroll`, wide <= 0, `${wide} px too wide`);
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok);
  console.error(`${results.length - failed.length} of ${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

async function call(origin, headers, method, url) {
  const response = await fetch(`${origin}${url}`, { method, headers });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// The harness's cookie file, once it is written and the server answers.
async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const end = Date.now() + 180e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`serve_preview.py exited with ${server.exitCode}`);
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      const up = await fetch(`${info.origin}/healthz`).then((response) => response.ok, () => false);
      if (up) return info;
    }
    await sleep(200);
  }
  throw new Error("serve_preview.py did not come up within 180 s");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
