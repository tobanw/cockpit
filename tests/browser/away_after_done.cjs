// Remove in "Forgot to pause the timer?" takes the time back also when the step closed a moment before
// (TRACK-4, feedback 267: "timer removed just after clicking done gave an error of time not removed"). Task done
// ends the step's timer; the question, still open on the page, then answered "Time not removed: no timer runs".
// Checks, at laptop and phone width:
// - a timer left running for an hour without input asks "Forgot to pause the timer?";
// - with the step closed while the question is open, Remove says "Removed …" and no error;
// - Cockpit ends the step's span at the time the user left, so the item keeps only the time before it.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/away_after_done.cjs [screenshot folder]

"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
// The harness's agent token and second fake session (tests/conftest.py).
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "away-test", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The running span started an hour ago, and no page had input since: the timer asks whether the user left.
function leftAnHourAgo(work) {
  execFileSync(PYTHON, ["-I", "-c", [
    "import sqlite3, sys",
    "conn = sqlite3.connect(sys.argv[1])",
    "conn.execute(\"UPDATE time_spans SET started_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 minutes') WHERE ended_at IS NULL\")",
    "conn.execute('DELETE FROM input_minutes')",
    "conn.commit()",
  ].join("\n"), path.join(work, "cockpit.db")]);
}

function spanOf(work, stepId) {
  const out = execFileSync(PYTHON, ["-I", "-c", [
    "import json, sqlite3, sys",
    "conn = sqlite3.connect(sys.argv[1])",
    "print(json.dumps(conn.execute('SELECT started_at, ended_at, ended_by FROM time_spans WHERE step_id = ? ORDER BY id DESC', (int(sys.argv[2]),)).fetchone()))",
  ].join("\n"), path.join(work, "cockpit.db"), String(stepId)]);
  return JSON.parse(out);
}

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-away-done-");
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
    const agent = (method, url, body) => call(info.origin, AGENT, method, url, body);
    const user = (method, url, body) => call(info.origin, cookie, method, url, body);

    // The copied database's open steps are snoozed and its timer paused, so this run's step is Next up.
    const copied = await user("GET", "/api/state");
    if (copied.timer) await user("POST", `/api/steps/${copied.timer.step_id}/timer/pause`);
    await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
    browser = await chromium.launch({ executablePath: CHROMIUM });

    for (const width of [1440, 390]) {
      const key = `note:away-done-${Date.now()}`;
      const item = await agent("PUT", "/api/items", { key, title: "Away after done test", priority: "urgent" });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `review:away-done-${width}`, ask: "Away after done test", score: 100, session_id: SESSION_B,
        body: "Away after done test body.",
      });
      const stepId = answer.step.id;
      await user("POST", `/api/steps/${stepId}/timer/start`);
      leftAnHourAgo(work);
      const since = (await user("GET", "/api/state")).timer.away_since;

      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 600, hasTouch: width < 600 });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // The 409 of the bug shows as a console error too; any other console error fails the run as well.
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      await page.goto(`${info.origin}/classic`);
      const dialog = page.locator("#time-dialog");
      await dialog.locator("h2").waitFor();
      const title = await dialog.locator("h2").textContent();
      check(`${width}: an hour without input asks "Forgot to pause the timer?"`, title === "Forgot to pause the timer?", title);
      if (shots) await dialog.screenshot({ path: path.join(shots, `away-${width}.png`) });

      // The page sees no new state from here on, as when Task done and Remove come a second apart.
      await page.route("**/api/state", (route) => route.abort());
      const finish = { step_id: stepId, how: "complete", answer: null, reason: "", session_id: SESSION_B };
      await user("POST", `/api/items/${item.id}/finish`, finish);
      await dialog.locator("button.primary").click();
      await sleep(800);
      const toastText = await page.locator("#toast").textContent();
      check(`${width}: Remove after the close says "Removed …"`, /^Removed /.test(toastText) && !/not removed/i.test(toastText), toastText);
      const span = spanOf(work, stepId);
      check(`${width}: the span ends when the user left`, span && span[1] === since && span[2] === "away", JSON.stringify(span));
      if (shots) await page.screenshot({ path: path.join(shots, `removed-${width}.png`) });
      await page.unroute("**/api/state");

      const unexpected = errors.filter((text) => !/Failed to load resource: net::ERR_FAILED/.test(text));
      check(`${width}: no page errors`, unexpected.length === 0, unexpected.join(" | "));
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

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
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
