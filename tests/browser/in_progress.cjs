// The sidebar's In progress list (SPEC VIEW-17; feedback 227). Puts a list of three items that wait on someone
// other than the user, then checks, at desktop and phone width:
// - the section shows after Priorities, with each item's title and the sweep's line, in the order put;
// - a long line wraps instead of being cut off;
// - pressing an entry opens that item in Board's All work;
// - an empty list hides the section.
// Saves a screenshot of the section per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/in_progress.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LINES = [
  "IG-11 reviews the scorer fix",
  "Goes to prod with Tuesday's release, then comes back to you to check the numbers there",
  "Cody decides the rollout date on Monday",
];

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-in-progress-"));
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
    const headers = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const state = await fetch(`${info.origin}/api/state`, { headers }).then((response) => response.json());
    const picked = state.items.filter((item) => !item.archived && item.stage !== "done" && item.ball !== "you").slice(0, 3);
    if (picked.length < 3) throw new Error(`the copied database has ${picked.length} items in progress; the check needs 3`);
    const put = (entries) => fetch(`${info.origin}/api/in-progress`, { method: "PUT", headers, body: JSON.stringify({ entries }) });
    const stored = await put(picked.map((item, index) => ({ item_id: item.id, line: LINES[index] })));
    check("the list is stored", stored.ok, `HTTP ${stored.status}: ${await stored.text()}`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark" });
      await context.setExtraHTTPHeaders({ cookie: headers.cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const section = page.locator("#in-progress");
      await section.locator("li").first().waitFor();

      const seen = await page.evaluate(() => {
        const section = document.getElementById("in-progress");
        return {
          after: section.previousElementSibling && section.previousElementSibling.id,
          head: section.querySelector("h2, h3, .section-head")?.textContent.trim(),
          entries: [...section.querySelectorAll("li")].map((li) => ({
            id: Number(li.dataset.progress), title: li.querySelector(".pin-title").textContent, line: li.querySelector(".pin-sub").textContent,
          })),
        };
      });
      check(`${width} px: the section comes after Priorities`, seen.after === "goals", seen.after);
      check(`${width} px: it is headed In progress`, (seen.head || "").startsWith("In progress"), seen.head);
      const expected = picked.map((item, index) => ({ id: item.id, title: item.title, line: LINES[index] }));
      check(`${width} px: titles and lines show in the order put`, JSON.stringify(seen.entries) === JSON.stringify(expected),
        JSON.stringify(seen.entries));
      const long = section.locator("li").nth(1).locator(".pin-sub");
      const wraps = await long.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth + 1, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }));
      check(`${width} px: a long line wraps instead of being cut off`, !wraps.cut && wraps.lines >= 2, JSON.stringify(wraps));
      const shot = path.join(work, `in-progress-${width}.png`);
      await section.screenshot({ path: shot });
      console.error(`  screenshot ${shot}`);

      // On a phone the sidebar sits below the main column; the press works the same.
      await section.locator("li").first().locator("button").click();
      const opened = await waitFor(() => page.evaluate((id) => ({
        view: document.documentElement.dataset.view || document.body.dataset.view || document.querySelector("[data-view].on, [data-view][aria-current]")?.dataset.view,
        open: !!document.querySelector(`#work .row.open[data-item="${id}"]`),
      }), picked[0].id), (now) => now.open);
      check(`${width} px: pressing an entry opens its item in All work`, opened.open, JSON.stringify(opened));
      check(`${width} px: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }

    const cleared = await put([]);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: headers.cookie });
    const page = await context.newPage();
    await page.goto(`${info.origin}/`);
    await page.locator("#goals").waitFor();
    await sleep(500);
    const hidden = await page.locator("#in-progress").evaluate((el) => ({ children: el.children.length, display: getComputedStyle(el).display }));
    check("an empty list hides the section", cleared.ok && hidden.children === 0 && hidden.display === "none", JSON.stringify(hidden));
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

// The value `read` gives once `ok` holds it, or its last value after 3 s.
async function waitFor(read, ok) {
  const end = Date.now() + 3000;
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
