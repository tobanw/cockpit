// The receipt under a step's reply box shows the user's words, not the session's name (to-do 438: "very confused why
// this text is here and how it can be assumed I will ever read such text", on a receipt that read "Sent to some agents
// decided to stop until the 7th of november obviou"). Checks, at laptop and phone width:
// - after Send on a step whose session has a long name, the receipt says "You sent" and the user's words show;
// - the session's name is nowhere in the receipt;
// - the words take most of the receipt's line.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/receipt_names.cjs [screenshot folder]

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "receipt-test", "content-type": "application/json" };
const LONG_NAME = "some agents decided to stop until the 7th of november obviou";

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-receipt-names-");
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

    const copied = await user("GET", "/api/state");
    if (copied.timer) await user("POST", `/api/steps/${copied.timer.step_id}/timer/pause`);
    await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
    browser = await chromium.launch({ executablePath: CHROMIUM });

    for (const width of [1440, 390]) {
      const key = `note:receipt-${width}-${Date.now()}`;
      await agent("PUT", "/api/items", { key, title: "Receipt test", priority: "urgent", sessions: [SESSION_B] });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `review:receipt-${width}`, ask: "Receipt test", score: 100, session_id: SESSION_B, body: "Receipt test body.",
      });
      const id = answer.step.id;

      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 600, hasTouch: width < 600 });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/classic`, { timeout: 90000 });
      const card = page.locator(`#next article[data-step="${id}"]`).first();
      await card.waitFor({ timeout: 90000 });
      // The receipt shows when the step is back with the user: a message sent from it, its session named at length.
      const words = `Please also check the staging numbers before Friday ${width}`;
      await page.evaluate(([id, words, name]) => {
        const step = ui.state.queue.find((other) => other.id === id);
        ui.sent.set(id, { text: words, at: new Date().toISOString(), version: stepVersion(step), to: name, id: 987654321, state: "sent" });
        render();
      }, [id, words, LONG_NAME]);
      const receipt = card.locator(".receipt").first();
      await receipt.waitFor();
      const shown = await receipt.evaluate((el) => {
        const to = el.querySelector(".receipt-to");
        const text = el.querySelector(".receipt-text");
        return { to: to.textContent, text: text.textContent, all: el.textContent, textWidth: text.getBoundingClientRect().width, width: el.getBoundingClientRect().width };
      });
      check(`${width}: the receipt says "You sent"`, shown.to === "You sent", shown.to);
      check(`${width}: the receipt holds the user's words`, shown.text === words, shown.text);
      check(`${width}: the session's name is not in the receipt`, !shown.all.includes("some agents"), shown.all);
      check(`${width}: the words take most of the line`, shown.textWidth > shown.width * 0.5, `${shown.textWidth} of ${shown.width}`);
      if (shots) await card.screenshot({ path: path.join(shots, `receipt-${width}.png`) });
      check(`${width}: no page errors`, errors.length === 0, errors.join("; "));
      await context.close();
      // The next width's step takes Next up.
      await user("POST", `/api/steps/${id}/snooze`, { until: "2099-01-01T08:00:00Z" });
    }
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
  }
  const failed = results.filter((result) => !result.ok).length;
  console.error(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  if (failed) process.exitCode = 1;
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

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
