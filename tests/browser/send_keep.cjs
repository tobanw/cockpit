// Send and keep working on it (CONTROL-22; item 358: "a button thant sends message while keeping the step open and
// current"), in the menu of the arrow attached to Send (feedback 360).
// Checks:
// - a step's reply box shows the arrow beside Send once it holds words, and not while it is empty; it opens a menu
//   with Send and keep working on it, which fits on the page;
// - pressing that sends the words to the step's session as a message that keeps the step: the step stays Next up
//   with its timer running, nothing moves to You handed these, the box empties, and a toast says so;
// - Ctrl+Shift+Enter in the box does the same;
// - Send (Ctrl+Enter) still hands the step off afterwards;
// - the arrow and its menu fit at phone width, in both looks.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/send_keep.cjs [screenshot folder]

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
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "send-keep-test", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits up to 90 s for `ready` to answer true; the checks after it say what failed.
async function until(ready) {
  const end = Date.now() + 90e3;
  while (Date.now() < end && !(await ready())) await sleep(300);
}

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-send-keep-");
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
    for (const step of [...copied.queue, ...copied.ready_next]) await user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" });

    const key = `note:send-keep-${Date.now()}`;
    await agent("PUT", "/api/items", { key, title: "Send keep test", priority: "urgent", sessions: [SESSION_B] });
    const answer = await agent("POST", "/api/steps", {
      item_key: key, need: "decide:send-keep", ask: "Keep only raters who clearly agree?", score: 100, session_id: SESSION_B,
      body: "Low-agreement raters stay out of the holdout, so the comparison uses clear labels only.",
    });
    const id = answer.step.id;
    await user("POST", `/api/steps/${id}/timer/start`);
    const state = () => user("GET", "/api/state");
    const running = async () => (await state()).timer?.step_id === id;
    const keptMessages = async () => (await state()).messages.filter((message) => message.step_id === id && message.keeps_step === 1);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
    const page = await context.newPage();
    page.setDefaultTimeout(90000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(`${info.origin}/classic`, { timeout: 60000 });

    const card = page.locator(`#next [data-step="${id}"]`);
    await card.waitFor({ timeout: 90000 });
    const reply = card.locator(`textarea[data-key="msg:step:${id}"]`);
    const more = card.locator("summary.send-more");
    const keep = card.locator("button.send-keep");
    const openWays = async () => {
      if (!(await card.locator("details.send-ways").evaluate((el) => el.open))) await more.click({ noWaitAfter: true });
      await keep.waitFor({ state: "visible" });
    };
    const toastText = () => page.locator("#toast").evaluate((el) => el.textContent);

    await reply.focus();
    check("an empty reply box shows no arrow beside Send", !(await more.isVisible()), "it shows");
    await reply.fill("Start pulling the agreement numbers");
    await more.waitFor({ state: "visible" });
    if (shots) await card.screenshot({ path: path.join(shots, "closed.png") });
    await openWays();
    check("the arrow opens Send and keep working on it", await keep.isEnabled() && /Send and keep working on it/.test(await keep.innerText()), await keep.innerText());
    const title = (await keep.getAttribute("data-tip")) || (await keep.getAttribute("title"));
    check("its hover text says the step stays open", /step stays\s+open/.test(title || ""), title);
    // The menu sits on the page, and the shortcut beside Send and keep working on it stays on one line.
    const fitsPage = () => card.evaluate((el) => {
      const list = el.querySelector(".send-ways .menu-list").getBoundingClientRect();
      const when = el.querySelector("button.send-keep .when");
      const box = when.getBoundingClientRect();
      const oneLine = box.height < 2 * parseFloat(getComputedStyle(when).fontSize) && box.right <= list.right;
      return list.left >= 0 && list.right <= window.innerWidth && list.top >= 0 && oneLine;
    });
    check("the menu fits on the page, its shortcut on one line inside it", await fitsPage(), "it runs off the page or the shortcut wraps");
    if (shots) await page.screenshot({ path: path.join(shots, "button.png"), clip: await card.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left, y: Math.max(0, box.bottom - 260), width: box.width, height: Math.min(260, box.bottom) };
    }) });

    await keep.click({ noWaitAfter: true });
    const toasted = await page.waitForFunction(() => /the step stays with you/.test(document.getElementById("toast").textContent))
      .then(() => true, () => false);
    await until(async () => (await keptMessages()).length === 1);
    check("the toast says the step stays", toasted, await toastText());
    check("the box empties", (await reply.inputValue()) === "", await reply.inputValue());
    check("the step is still Next up", await card.count() === 1, "the card left Next up");
    const after = await state();
    check("the step stays in the queue", after.queue.some((step) => step.id === id), JSON.stringify(after.queue.map((step) => step.id)));
    check("nothing moved to You handed these", !after.with_agents.some((step) => step.id === id), "the step is with the agent");
    check("the timer still runs", after.timer?.step_id === id, JSON.stringify(after.timer));
    const first = await keptMessages();
    check("the message went to the step's session and keeps the step",
      first.length === 1 && first[0].session_id === SESSION_B && first[0].text === "Start pulling the agreement numbers", JSON.stringify(first));
    if (shots) await page.screenshot({ path: path.join(shots, "after-keep.png") });

    // Ctrl+Shift+Enter does the same.
    await reply.focus();
    await reply.fill("Also check the March labels");
    await page.keyboard.press("Control+Shift+Enter");
    await until(async () => (await keptMessages()).length === 2);
    check("Ctrl+Shift+Enter sends a second message that keeps the step", (await keptMessages()).length === 2, JSON.stringify(await keptMessages()));
    check("after Ctrl+Shift+Enter the step is still Next up", await card.count() === 1, "the card left");
    check("after Ctrl+Shift+Enter the timer still runs", await running(), "the timer stopped");

    // Phone width, both looks: the arrow sits beside Send inside the card, and its menu on the page.
    for (const scheme of ["light", "dark"]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await reply.focus();
      await reply.fill("x");
      await openWays();
      check(`at 390 px in ${scheme} the menu fits on the page, its shortcut on one line inside it`, await fitsPage(), "it runs off the page or the shortcut wraps");
      const fits = await card.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const key = el.querySelector("summary.send-more").getBoundingClientRect();
        const send = el.querySelector(".composer-foot .send").getBoundingClientRect();
        const overlap = !(key.right <= send.left || send.right <= key.left || key.bottom <= send.top || send.bottom <= key.top);
        const inside = key.left >= box.left && key.right <= box.right;
        const wide = document.documentElement.scrollWidth - window.innerWidth;
        const over = [...document.querySelectorAll("body *")].filter((each) => each.getBoundingClientRect().right > window.innerWidth + 0.5)
          .slice(0, 5).map((each) => `${each.tagName}.${each.className}`);
        return { ok: inside && !overlap && wide <= 0, inside, overlap, wide, over };
      });
      check(`at 390 px in ${scheme} the arrow fits beside Send`, fits.ok, JSON.stringify(fits));
      if (shots) await page.screenshot({ path: path.join(shots, `phone-${scheme}.png`) });
      await page.keyboard.press("Escape");
      await reply.fill("");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });

    // Send still hands it off, also right after a Send, keep step that is slow to arrive: the hand-off waits for it.
    await page.route("**/send-keep", async (route) => { await sleep(2000); await route.continue(); });
    await reply.focus();
    await reply.fill("Prepare the holdout");
    await openWays();
    await keep.click({ noWaitAfter: true });
    await reply.focus();
    await reply.fill("Go with clear agreement only");
    await page.keyboard.press("Control+Enter");
    await until(async () => (await state()).with_agents.some((step) => step.id === id));
    const handed = await state();
    check("Ctrl+Enter still hands the step off", handed.with_agents.some((step) => step.id === id), JSON.stringify(handed.with_agents.map((step) => step.id)));
    const ours = handed.messages.filter((message) => message.step_id === id);
    const slow = ours.find((message) => message.text === "Prepare the holdout");
    const final = ours.find((message) => message.text === "Go with clear agreement only");
    check("a slow Send, keep step still goes, before the hand-off", slow && final && slow.keeps_step === 1 && slow.id < final.id,
      JSON.stringify(ours.map((message) => [message.id, message.text, message.keeps_step])));

    check("no page errors", errors.length === 0, errors.join(" | "));
    await context.close();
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
