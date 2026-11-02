// Busy and Waiting below the queue (SPEC VIEW-27; to-do 392, step 864). On the page with the list at its left and on
// the classic page, checks:
// - the list of work has the groups Busy and Waiting, both folded when the page opens, and none of the groups by who
//   holds the ball (another person, a bot, a merge, with agents, no one, handed to agents);
// - opened, a Waiting row's hover shows the dark tooltip with the item's line from the server (what it waits for),
//   and a Busy row's shows the agent's goal;
// Saves a screenshot of each tooltip in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/busy_waiting.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OLD_GROUPS = ["people", "bots", "merge", "agents", "nobody", "handed"];

async function main() {
  const work = workFolder("cockpit-busy-waiting-");
  const server = spawn(path.join(__dirname, "..", "..", ".venv", "bin", "python"), [path.join(__dirname, "serve_preview.py"), work],
    { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = `${info.name}=${info.value}`;
    const state = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((response) => response.json());
    const items = new Map(state.items.map((item) => [String(item.id), item]));

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [page_path, groupSel, rowSel, hoverSel] of [
      ["/", (group) => `#sidebar details.sidebar-group.${group}`, "li[data-item]", ".side-row"],
      ["/classic", (group) => `#work details.group.${group}`, ".row[data-item]", ".row-title"],
    ]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      // The live database's copy can open the "Back after" dialog over the page while the user's timer is idle; answer it
      // with Return whenever it shows, so it never takes the test's clicks.
      await page.addLocatorHandler(page.locator("dialog#idle[open]"), (dialog) => dialog.locator("button", { hasText: "Return" }).click()
        // The test may close its page while an answer is under way.
        .catch((error) => { if (!/has been closed/.test(error.message)) throw error; }));
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}${page_path}`);
      await page.locator(groupSel("waiting")).waitFor({ state: "attached" });
      for (const group of ["busy", "waiting"]) {
        const open = await page.locator(groupSel(group)).evaluate((el) => el.open);
        check(`${page_path}: ${group} starts folded`, !open, "open");
      }
      const old = await page.evaluate((names) => names.filter((name) => document.querySelector(`details.${name}`)), OLD_GROUPS);
      check(`${page_path}: no group by who holds the ball`, old.length === 0, old.join(", "));
      for (const group of ["waiting", "busy"]) {
        await page.locator(`${groupSel(group)} > summary`).click();
        // A snoozed step's row in Waiting says when it wakes instead (snoozed_waiting.cjs).
        const row = page.locator(`${groupSel(group)} ${rowSel}:not(.snoozed)`).first();
        const item = items.get(await row.getAttribute("data-item"));
        // The page adds the time in the user's zone to a line with tip_at; the check reads the line's start.
        const expected = (one) => one.tip;
        await row.locator(hoverSel).first().hover();
        const tip = page.locator(".tip");
        await waitFor(() => tip.evaluate((el) => !el.hidden), (shown) => shown);
        const seen = await tip.evaluate((el) => ({ text: el.textContent, hidden: el.hidden, bg: getComputedStyle(el).backgroundColor }));
        check(`${page_path}: a ${group} row's hover shows "${expected(item)}"`, !seen.hidden && seen.text.includes(expected(item)), JSON.stringify(seen));
        const [r, g, b] = seen.bg.match(/[\d.]+/g).map(Number);
        check(`${page_path}: the ${group} tooltip is dark`, r + g + b < 200, seen.bg);
        await page.screenshot({ path: path.join(work, `${page_path === "/" ? "sidebar" : "classic"}-${group}.png`) });
        await page.mouse.move(0, 0);
        await sleep(300);
      }
      check(`${page_path}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
    console.error(`  screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

// The value `read` gives once `ok` holds it, or its last value after 5 s.
async function waitFor(read, ok) {
  const end = Date.now() + 5000;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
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
