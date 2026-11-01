// The step Next up shows after a close keeps its place, also while the server is slow to answer (SPEC NEXT-16;
// to-do 445, 1 Nov 2026: after Looks good on a finish step, Next up showed the next step for 7 s, then a newer,
// higher-scored step that took the freed place replaced it). On a copy of the live database, each round snoozes the
// steps there, puts four queued steps, the first a finish step on an item of its own, and a fifth, higher-scored step
// that waits in Ready next because no queued step is more than 10 below it. It starts the first step's timer, presses
// Task done and checks:
// - Next up shows the next queued step and no other until the close's answer came and the page polled;
// - the page asks the server to hold that step before the close's answer comes;
// - the step that waited took the freed place, and Next up shows Resorted naming it.
// Each round also withdraws the blocked calls the copy holds, which Next up would show first.
// Round one keeps the page focused, so the next step's timer starts too, also before the close's answer, and runs on
// the server after it. Round two takes the page's focus away right after the press, so no timer starts.
//
// Starts serve_slow.py (this checkout's Cockpit on a copy of the live database, every non-GET /api/ request held
// 2 s; README.md says what it needs) and drives a headless Chromium at 1280 px on the page at /. Prints one line per
// check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/close_next_holds.cjs
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "close-next-holds", "content-type": "application/json" };

async function main() {
  const work = workFolder("cockpit-close-next-");
  const server = spawn(path.join(__dirname, "..", "..", ".venv", "bin", "python"), [path.join(__dirname, "serve_slow.py"), work],
    { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const user = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const call = async (who, method, url, body) => {
      const response = await fetch(`${info.origin}${url}`, { method, headers: who, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status} ${await response.text()}`);
      return response.json();
    };
    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [round, focused] of [["focused", true], ["unfocused", false]]) {
      await closeRound({ browser, info, user, call, check, work, round, focused });
    }
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok).length;
  console.error(`${results.length - failed}/${results.length} checks pass`);
  process.exitCode = failed ? 1 : 0;
}

async function closeRound({ browser, info, user, call, check, work, round, focused }) {
  const named = (words) => `${round}: ${words}`;
  const copied = await call(user, "GET", "/api/state");
  await Promise.all([...copied.queue, ...copied.ready_next].map((step) => call(user, "POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
  // A blocked call copied from the live database would show on Next up above the queue.
  await Promise.all(copied.permission_requests.map((request) =>
    call(AGENT, "POST", `/api/permissions/requests/${request.id}/withdraw`, { session_id: request.session_id })));
  const stamp = `${round}-${Date.now()}`;
  const keys = { finish: `note:close-next-finish-${stamp}`, work: `note:close-next-work-${stamp}`, late: `note:close-next-late-${stamp}` };
  await call(AGENT, "PUT", "/api/items", { key: keys.finish, title: "Priorities box above Search", stage: "prod", sessions: [SESSION_B] });
  await call(AGENT, "PUT", "/api/items", { key: keys.work, title: "Folder on blocked-call cards", stage: "building", sessions: [SESSION_B] });
  await call(AGENT, "PUT", "/api/items", { key: keys.late, title: "Reply to Michał", stage: "building", sessions: [SESSION_B] });
  const put = async (body) => (await call(AGENT, "POST", "/api/steps", { session_id: SESSION_B, ...body })).step;
  const finish = await put({ item_key: keys.finish, need: "complete", ask: "Priorities sit above Search: confirm it is done", score: 90 });
  const second = await put({ item_key: keys.work, need: "n1", ask: "Show the folder on blocked-call cards?", score: 70 });
  await put({ item_key: keys.work, need: "n2", ask: "Keep the folder short?", score: 69 });
  await put({ item_key: keys.work, need: "n3", ask: "Name the folder in the tooltip?", score: 68 });
  const late = await put({ item_key: keys.late, need: "reply", ask: "Post this reply to Michał?", score: 75 });
  const before = await call(user, "GET", "/api/state");
  check(named("the fifth step waits in Ready next"), before.ready_next.some((step) => step.id === late.id) && !before.queue.some((step) => step.id === late.id),
    JSON.stringify(before.queue.map((step) => [step.id, step.score])));

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  await context.setExtraHTTPHeaders({ cookie: user.cookie });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // When the close's answer comes and when the page asks to hold the next step, on the test's clock (the page's is the same).
  const times = { closeAnswered: null, holdAsked: null };
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith(`/api/steps/${second.id}/hold`) && !times.holdAsked) times.holdAsked = Date.now();
  });
  page.on("response", (response) => {
    // Task done on an item's last step finishes the item (CONTROL-15).
    if (response.request().method() === "POST" && response.url().endsWith(`/api/items/${finish.item_id}/finish`)) times.closeAnswered = Date.now();
  });
  try {
    // The copy of the live data takes a while to draw on a loaded devbox.
    await page.goto(`${info.origin}/`, { timeout: 60000 });
    await page.locator(`#next [data-step="${finish.id}"]`).waitFor({ timeout: 30000 });
    // The user works on the finish step: its timer runs, on the page at once and on the server 2 s later.
    await page.evaluate((id) => setTimer(id, true), finish.id);
    await page.waitForFunction(async (id) => {
      const state = await (await fetch("/api/state", { credentials: "same-origin" })).json();
      return state.timer && state.timer.step_id === id;
    }, finish.id, { polling: 500, timeout: 20000 });
    times.closeAnswered = null;

    // From the press on, the page notes each step Next up shows and when a timer first runs on the page for another step.
    await page.mouse.move(400, 300);
    await page.evaluate((id) => {
      window.__seen = [];
      window.__started = null;
      window.__looking = setInterval(() => {
        const shown = ui.next && ui.next.id;
        if (shown && shown !== id && window.__seen.at(-1) !== shown) window.__seen.push(shown);
        const timer = drawn(ui.state).timer;
        if (!window.__started && timer && timer.step_id !== id) window.__started = { step: timer.step_id, at: Date.now() };
      }, 50);
    }, finish.id);
    // Round two: the user switches to another window with the press, so the page has no focus from then on (set
    // before the press, so the page's one-second tick cannot start a timer in between).
    if (!focused) await page.evaluate(() => { document.hasFocus = () => false; });
    await page.locator(`#next [data-step="${finish.id}"] .actions button.task-done`).first().click();
    // The close and the hold are through, and the page polled after them.
    await sleep(15000);
    const seen = await page.evaluate(() => { clearInterval(window.__looking); return { steps: window.__seen, started: window.__started }; });
    check(named("Next up shows the next queued step and nothing else after the close"), seen.steps.length === 1 && seen.steps[0] === second.id,
      `Next up showed ${JSON.stringify(seen.steps)}; the next queued step is ${second.id}`);
    check(named("the close's answer came"), Boolean(times.closeAnswered), "no answer seen");
    check(named("the page asks to hold that step before the close's answer comes"),
      Boolean(times.holdAsked) && Boolean(times.closeAnswered) && times.holdAsked < times.closeAnswered, JSON.stringify(times));
    const after = await call(user, "GET", "/api/state");
    if (focused) {
      check(named("its timer starts on the page before the close's answer comes"),
        Boolean(seen.started) && seen.started.step === second.id && Boolean(times.closeAnswered) && seen.started.at < times.closeAnswered,
        JSON.stringify({ ...seen.started, ...times }));
      check(named("its timer runs on the server"), Boolean(after.timer) && after.timer.step_id === second.id, JSON.stringify(after.timer));
    } else {
      check(named("no timer starts while the page has no focus"), !seen.started && !after.timer, JSON.stringify({ page: seen.started, server: after.timer }));
    }
    check(named("the step that waited took the freed place"), after.queue.some((step) => step.id === late.id), JSON.stringify(after.queue.map((step) => step.id)));
    const resorted = await page.evaluate(() => {
      const key = document.querySelector("#next .reorder.resorted");
      return key ? key.getAttribute("title") || key.getAttribute("aria-label") || key.textContent : null;
    });
    check(named("Next up shows Resorted, naming the step that took the place"), Boolean(resorted) && resorted.includes("Michał"), String(resorted));
    await page.locator("#next").screenshot({ path: path.join(work, `close-next-holds-${round}.png`) });
    check(named("the page threw no errors"), errors.length === 0, errors.join(" | "));
    // The next round starts with no timer running.
    if (after.timer) await page.evaluate((id) => setTimer(id, false), after.timer.step_id);
    await sleep(3000);
  } finally {
    await context.close();
  }
}

// The harness's cookie file, once it is written and the server answers.
async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const end = Date.now() + 90e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`serve_slow.py exited with ${server.exitCode}`);
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      const up = await fetch(`${info.origin}/healthz`).then((response) => response.ok, () => false);
      if (up) return info;
    }
    await sleep(200);
  }
  throw new Error("serve_slow.py did not come up within 90 s");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
