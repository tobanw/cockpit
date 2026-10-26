// Quick steps before long ones (SPEC RANK-16): the rank's explanation names the size part.
// Puts size small on the first queued step and size large on another, then checks at desktop and phone width,
// light and dark, that the rank tooltips say "quick step +15" and "long step -15" beside a rank that adds up.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/quick_first.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-quick-first-"));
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
    let state = await fetch(`${info.origin}/api/state`, { headers }).then((response) => response.json());
    const steps = [...state.queue, ...state.ready_next].filter((step) => !/^complete/.test(step.need));
    if (steps.length < 2) throw new Error("the copied database has fewer than two open steps");
    for (const [step, size] of [[steps[0], "small"], [steps[1], "large"]]) {
      const put = await fetch(`${info.origin}/api/steps`, { method: "POST", headers,
        body: JSON.stringify({ item_id: step.item_id, need: step.need, size }) });
      check(`step ${step.id} takes size ${size}`, put.ok, `HTTP ${put.status}: ${await put.text()}`);
    }
    state = await fetch(`${info.origin}/api/state`, { headers }).then((response) => response.json());
    const all = [...state.queue, ...state.ready_next];
    const small = all.find((step) => step.id === steps[0].id);
    const large = all.find((step) => step.id === steps[1].id);
    const sum = (step) => Math.round(Object.values(step.rank_parts).reduce((a, b) => a + b, 0) * 10) / 10;
    check("the small step's rank has +15 for its size and adds up", small.rank_parts.size === 15 && sum(small) === small.rank,
      JSON.stringify(small.rank_parts));
    check("the large step's rank has -15 for its size", large.rank_parts.size === -15, JSON.stringify(large.rank_parts));

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, scheme] of [[1280, "light"], [390, "dark"]]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: headers.cookie });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const tips = await waitFor(() => page.evaluate(() => [...document.querySelectorAll("[title], [data-tip]")]
        .map((el) => el.getAttribute("title") || el.dataset.tip || "").filter((text) => text.includes("Rank "))),
        (found) => found.some((text) => text.includes("quick step +15")));
      check(`${width} px ${scheme}: a tooltip names "quick step +15"`, tips.some((text) => text.includes(`Rank ${small.rank}:`) && text.includes("quick step +15")), tips.join(" | "));
      check(`${width} px ${scheme}: a tooltip names "long step -15"`, tips.some((text) => text.includes("long step -15")), tips.join(" | "));
      check(`${width} px ${scheme}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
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
