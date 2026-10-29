// Take back after Send says what became of the message, and gives its words back (feedback 244: "I clicked take
// back but nothing clear happened, I wanted to add a follow up message"). Checks, at laptop and phone width:
// - Send on Next up hands the step off, and the notice offers Take back;
// - Take back draws the step at the top of the queue at once, where Cockpit puts it, not in Ready next until
//   Cockpit answers (item 362: "I clicked take back ... but it took a long time to come back");
// - Take back brings the step back with its reply box open, holding the words that were not sent, and the
//   notice says the message was not sent and its words are back in the box;
// - no failed receipt stays under the box, and on Cockpit the message is set aside unsent;
// - Send from the box again hands the step off with the added words.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/take_back.cjs [screenshot folder]

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
// The harness's agent token and second fake session (tests/conftest.py).
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "take-back-test", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-take-back-"));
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
      const key = `note:take-back-${Date.now()}`;
      await agent("PUT", "/api/items", { key, title: "Take back test", priority: "urgent", sessions: [SESSION_B] });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `review:take-back-${width}`, ask: "Take back test", score: 100, session_id: SESSION_B,
        body: "Take back test body.",
      });
      const id = answer.step.id;

      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 600, hasTouch: width < 600 });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      await page.goto(`${info.origin}/classic`, { timeout: 90000 });
      const card = page.locator(`#next article[data-step="${id}"]`).first();
      // The first drawing of a copy of the live board can take long on a busy devbox.
      await card.waitFor({ timeout: 90000 });
      // What the page draws at the press, before Cockpit answers: the step taken back leads the queue, as Cockpit puts
      // it, rather than waiting in Ready next until Cockpit's answer moves it (item 362).
      const placed = await page.evaluate((id) => {
        const step = ui.state.queue.find((other) => other.id === id);
        const away = { ...step, handoff: { text: "x" }, handoff_message_id: 1, queued_at: null };
        const handed = { ...withoutStep(ui.state, id), with_agents: [away, ...ui.state.with_agents] };
        const back = applyAction(handed, away, "return");
        return { first: back.queue[0] && back.queue[0].id, ready: back.ready_next.some((other) => other.id === id), handoff: back.queue[0] && back.queue[0].handoff };
      }, id);
      check(`${width}: Take back draws the step at the top of the queue at once`, placed.first === id && !placed.ready && !placed.handoff, JSON.stringify(placed));
      const box = card.locator(`textarea[data-key="msg:step:${id}"]`);
      const words = `Create a summary of the changes ${width}`;
      await box.fill(words);
      await card.locator(".composer:not(.feedback-box) button.send").first().click();
      const takeBack = page.locator("#toast button", { hasText: "Take back" });
      await takeBack.waitFor();
      check(`${width}: Send hands the step off and the notice offers Take back`, true, "");
      await takeBack.click();

      await card.waitFor();
      const back = card.locator(`textarea[data-key="msg:step:${id}"]`);
      await back.waitFor();
      // The step shows at the press; its words come back once Cockpit says the message was stopped.
      await page.waitForFunction(([key, words]) => document.querySelector(`#next textarea[data-key="${key}"]`)?.value === words,
        [`msg:step:${id}`, words], { timeout: 20000 }).catch(() => {});
      check(`${width}: the reply box holds the words that were not sent`, (await back.inputValue()) === words, await back.inputValue());
      await page.locator("#toast .toast-text", { hasText: "Taken back" }).waitFor().catch(() => {});
      const toastText = await page.locator("#toast .toast-text").textContent();
      check(`${width}: the notice says the message was not sent and its words are back`,
        toastText === "Taken back. Your message was not sent; its words are back in the step's reply box to add to and send.", toastText);
      check(`${width}: no failed receipt stays under the box`, (await card.locator(".receipt.failed").count()) === 0, "a failed receipt shows");
      const state = await user("GET", "/api/state");
      const message = state.messages.find((other) => other.step_id === id);
      check(`${width}: Cockpit set the message aside unsent`, message && message.state === "failed" && Boolean(message.dismissed_at), JSON.stringify(message));
      if (shots) await card.screenshot({ path: path.join(shots, `taken-back-${width}.png`) });

      await back.press("End");
      await back.type(" and add a link to the PR.");
      await card.locator(".composer:not(.feedback-box) button.send").first().click();
      await page.locator("#toast button", { hasText: "Take back" }).waitFor();
      await sleep(500);
      const handed = (await user("GET", "/api/state")).with_agents.find((step) => step.id === id);
      check(`${width}: Send again hands the step off with the added words`,
        handed && handed.handoff.text === `${words} and add a link to the PR.`, JSON.stringify(handed && handed.handoff.text));

      check(`${width}: no page errors`, errors.length === 0, errors.join(" | "));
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
