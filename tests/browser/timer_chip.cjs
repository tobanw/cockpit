// The header's timer chip shows no time (TRACK-8; feedback 330, on the chip while it showed 0:01: "the number
// of seconds doens't need to be displayed here as well", and on 2026-10-26 on its finish step: "no it wasn't
// about seconds it was I don't want the time displayed"). Checks, at laptop and phone width:
// - while a step's timer runs, the header chip holds Pause and no time, and names the item in its tooltip;
//   the step's own clock on Next up shows the time ("20:03") and ticks;
// - while the step is paused, the header's grey chip holds play and no time, and the step's own clock
//   shows the time;
// - the running and the paused chip still look plainly different (TRACK-6), and the header fits the page.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/timer_chip.cjs [screenshot folder]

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
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "timer-chip-test", "content-type": "application/json" };

const CLOCK = /^(\d+:)?\d+:\d\d$/;

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-timer-chip-");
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
      const key = `note:timer-chip-${Date.now()}`;
      await agent("PUT", "/api/items", { key, title: "Timer chip test", priority: "urgent" });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `review:timer-chip-${width}`, ask: "Timer chip test", score: 100, session_id: SESSION_B,
        body: "Timer chip test body.",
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
      await page.goto(`${info.origin}/classic`);

      const chip = page.locator("#timer .timer-chip");
      const cardClock = page.locator(".step-timer.running .timer-clock");
      await chip.locator(".timer-button").waitFor().catch(async (error) => {
        if (shots) await page.screenshot({ path: path.join(shots, `missing-${width}.png`) });
        throw new Error(`${error.message}; page errors: ${errors.join(" | ")}; #timer: ${await page.locator("#timer").innerHTML()}`);
      });
      await cardClock.waitFor();
      const cardBefore = await cardClock.textContent();
      await sleep(2200);
      const card = await cardClock.textContent();
      const runningText = (await chip.textContent()).trim();
      check(`${width}: the running chip shows no time`, !/\d/.test(runningText), runningText);
      const buttons = await chip.locator("button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")).join(","));
      check(`${width}: the running chip holds only Pause`, buttons === "Pause timer", buttons);
      const tip = await chip.getAttribute("data-tip");
      check(`${width}: the running chip names the item in its tooltip`, (tip || "").startsWith("Timing Timer chip test"), tip);
      check(`${width}: the step's clock shows the time`, CLOCK.test(card) && card.startsWith("20:"), card);
      check(`${width}: the step's clock ticks`, card !== cardBefore, `${cardBefore} then ${card}`);
      const running = await chip.evaluate((el) => ({ cls: el.className, bg: getComputedStyle(el).backgroundColor }));
      check(`${width}: the running chip is not marked paused`, !/paused|held/.test(running.cls), running.cls);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${width}: the page has no sideways scroll`, overflow <= 0, `${overflow}px too wide`);
      const box = await chip.boundingBox();
      check(`${width}: the chip fits the page`, box && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
      if (shots) await page.screenshot({ path: path.join(shots, `running-${width}.png`) });

      await chip.locator(".timer-button").click();
      const pausedChip = page.locator("#timer .timer-chip.paused");
      await pausedChip.waitFor();
      const stepClock = page.locator(`#next [data-step="${answer.step.id}"] .step-timer:not(.running)`);
      await stepClock.waitFor();
      const pausedText = (await pausedChip.textContent()).trim();
      const clockText = (await stepClock.textContent()).trim();
      check(`${width}: the paused chip shows no time`, !/\d/.test(pausedText), pausedText);
      check(`${width}: the step's paused clock shows the time`, CLOCK.test(clockText), clockText);
      const paused = await pausedChip.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor }));
      check(`${width}: the paused chip looks different from the running one`, paused.bg !== running.bg, `${paused.bg} vs ${running.bg}`);
      if (shots) await page.screenshot({ path: path.join(shots, `paused-${width}.png`) });

      check(`${width}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
      // A paused step keeps its place as Next up; snoozed, it leaves Next up to the next width's step.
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
