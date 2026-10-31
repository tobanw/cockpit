// The page has no timer chip; a step's own clock shows its time and holds Pause and play (TRACK-8; feedback 370,
// 31 Oct, on the chip: "not sure what this area is and for about, I would just remove it"). Checks, on the page
// at / and at /classic, at laptop and phone width:
// - while a step's timer runs, the page has no timer chip, and the step's clock on Next up shows the time
//   ("20:03"), ticks and holds Pause;
// - Pause on the step's clock stops the timer on Cockpit, and the stopped clock shows the time beside play;
// - the page has no sideways scroll;
// - on the page at /, play on the stopped clock starts the timer again; showing another item (as a row, Search or
//   the keyboard does, all through selectItem) stops it on that step with "Paused: you left the step" (the shown
//   item's step may start its own timer, on its own card, as opening a step does), and its Continue shows the
//   timed item again with its timer running, so no timer runs out of sight.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/timer_clock.cjs [screenshot folder]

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
// The harness's agent token and second fake session (tests/conftest.py).
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "timer-clock-test", "content-type": "application/json" };

const CLOCK = /^(\d+:)?\d+:\d\d$/;

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-timer-clock-");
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

    for (const [where, width] of [["/", 1440], ["/", 390], ["/classic", 1440], ["/classic", 390]]) {
      const name = `${where} ${width}`;
      const tag = `${where.slice(1) || "root"}-${width}`;
      const key = `note:timer-clock-${Date.now()}`;
      await agent("PUT", "/api/items", { key, title: "Timer clock test", priority: "urgent" });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `review:timer-clock-${tag}`, ask: "Timer clock test", score: 100, session_id: SESSION_B,
        body: "Timer clock test body.",
      });
      await user("POST", `/api/steps/${answer.step.id}/timer/start`);
      // 20 minutes and some seconds on the item, so the step's clock has something to show.
      await user("POST", `/api/items/${answer.step.item_id}/time/add`, { seconds: 1203 });

      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 600, hasTouch: width < 600 });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      await page.goto(`${info.origin}${where}`);

      const running = page.locator(`#next [data-step="${answer.step.id}"] .step-timer.running`);
      await running.waitFor({ timeout: 15000 }).catch(async (error) => {
        if (shots) await page.screenshot({ path: path.join(shots, `missing-${tag}.png`) });
        throw new Error(`${error.message}; page errors: ${errors.join(" | ")}`);
      });
      const cardClock = running.locator(".timer-clock");
      const before = await cardClock.textContent();
      await sleep(2200);
      const after = await cardClock.textContent();
      const chips = await page.locator("#timer, .timer-chip").count();
      check(`${name}: the page has no timer chip`, chips === 0, `${chips} found`);
      check(`${name}: the step's clock shows the time`, CLOCK.test(after) && after.startsWith("20:"), after);
      check(`${name}: the step's clock ticks`, after !== before, `${before} then ${after}`);
      const pause = running.locator(".timer-button");
      const label = await pause.getAttribute("aria-label");
      check(`${name}: the step's clock holds Pause`, label === "Pause timer", label);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${name}: the page has no sideways scroll`, overflow <= 0, `${overflow}px too wide`);
      if (shots) await page.screenshot({ path: path.join(shots, `running-${tag}.png`) });

      await pause.click();
      const stopped = page.locator(`#next [data-step="${answer.step.id}"] .step-timer:not(.running)`);
      await stopped.waitFor();
      await sleep(500);
      const state = await user("GET", "/api/state");
      check(`${name}: Pause stops the timer on Cockpit`, !state.timer, JSON.stringify(state.timer));
      const clockText = (await stopped.textContent()).trim();
      check(`${name}: the stopped clock shows the time`, CLOCK.test(clockText), clockText);
      const play = stopped.locator(".timer-button");
      const playLabel = await play.getAttribute("aria-label");
      check(`${name}: the stopped clock has play`, (await play.count()) === 1 && /start|resume|play/i.test(playLabel || ""), playLabel);
      if (shots) await page.screenshot({ path: path.join(shots, `paused-${tag}.png`) });

      if (where === "/") {
        await play.click();
        await running.waitFor();
        const other = `note:timer-clock-other-${Date.now()}`;
        await agent("PUT", "/api/items", { key: other, title: "Timer clock other", priority: "low" });
        const second = await agent("POST", "/api/steps", {
          item_key: other, need: `review:timer-clock-other-${tag}`, ask: "Timer clock other", score: 10, session_id: SESSION_B,
          body: "Timer clock other body.",
        });
        await page.waitForFunction((id) => ui.state && ui.state.items.some((item) => item.id === id), second.step.item_id, { timeout: 15000 });
        await page.evaluate((id) => selectItem(id), second.step.item_id);
        await page.locator(`#next [data-step="${second.step.id}"]`).waitFor();
        await sleep(800);
        const away = await user("GET", "/api/state");
        check(`${name}: showing another item stops the timer on the step left`, !away.timer || away.timer.step_id === second.step.id, JSON.stringify(away.timer));
        const shownClock = away.timer ? await page.locator(`#next [data-step="${second.step.id}"] .step-timer.running`).count() : 1;
        check(`${name}: a running timer shows on the card in sight`, shownClock === 1, JSON.stringify(away.timer));
        const toastText = await page.locator("#toast .toast-text").textContent();
        check(`${name}: the toast says the step was left`, toastText === "Paused: you left the step", toastText);
        await page.locator("#toast button", { hasText: "Continue" }).click();
        await running.waitFor();
        await sleep(800);
        const back = await user("GET", "/api/state");
        check(`${name}: Continue shows the timed item with its timer running`,
          back.timer && back.timer.step_id === answer.step.id, JSON.stringify(back.timer));
        await user("POST", `/api/steps/${answer.step.id}/timer/pause`);
        await stopped.waitFor({ timeout: 15000 });
        await user("POST", `/api/steps/${second.step.id}/snooze`, { until: "2099-01-01T08:00:00Z" });
      }

      check(`${name}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
      // Snoozed, the step leaves Next up to the next run's step.
      await user("POST", `/api/steps/${answer.step.id}/snooze`, { until: "2099-01-01T08:00:00Z" });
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
