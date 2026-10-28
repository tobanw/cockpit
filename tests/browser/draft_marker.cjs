// A step holding an unsent draft (SPEC NEXT-16, feedback 345): the step shows plainly that words wait in its box.
// Checks, at phone and desktop width, on a step in Next up and one in the queue:
// - no mark while the box is empty;
// - typing shows "Unsent draft" in the card's head at once, and "Not sent yet" by Send;
// - beside Updated and a running timer the mark overlaps nothing and stays in the card;
// - away from the box, the box has its accent edge;
// - after a reload the mark is there again;
// - a collapsed queue row whose step holds a draft shows "Draft";
// - emptying the box takes the mark away;
// - no page errors.
// Saves a screenshot of the Next up card per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// A run takes about half a minute.
//
// Usage, from the checkout: node tests/browser/draft_marker.cjs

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
const TOKEN = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "draft-marker-test" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-draft-marker-"));
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = { cookie: `${info.name}=${info.value}`, origin: info.origin };
    const agent = (method, url, body) => call(info.origin, { ...TOKEN, "content-type": "application/json" }, method, url, JSON.stringify(body));
    const user = (method, url, body) => call(info.origin, { ...cookie, "content-type": "application/json" }, method, url,
      body === undefined ? undefined : JSON.stringify(body));

    // The copied database's open steps are snoozed, so this run's steps are Next up and the queue's first.
    const copied = await user("GET", "/api/state");
    await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
    const run = Date.now();
    const put = async (slug, title, score) => {
      const key = `note:${slug}-${run}`;
      await agent("PUT", "/api/items", { key, title, priority: "urgent" });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `${slug}-${run}`, ask: `${title}?`, score, session_id: SESSION_B, body: "Say yes or no.",
      });
      return answer.step.id;
    };
    const first = await put("draft-first", "Pick the pilot", 100);
    const second = await put("draft-second", "Merge the fix", 90);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      const context = await browser.newContext({ viewport: { width, height } });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const card = page.locator(`#next [data-step="${first}"]`).first();
      // The first drawing can take a while on a busy devbox.
      await card.waitFor({ timeout: 30e3 });
      const uncover = async () => {
        const cover = card.locator(".veiled").first();
        if (await cover.count()) await cover.click();
      };
      await uncover();
      const mark = card.locator(".step-context .draft-mark");
      const box = card.locator(`textarea[data-key="msg:step:${first}"]`);

      check(`${width} px: no mark while the box is empty`, (await mark.count()) === 1 && await mark.isHidden(), `${await mark.count()} marks`);
      await box.click();
      await page.keyboard.type("A call per pair would be 2 M calls");
      check(`${width} px: typing shows Unsent draft in the head at once`,
        await mark.isVisible() && (await mark.textContent()).includes("Unsent draft"), "hidden");
      // The "Next up" label is the head's ::before, leading the item's line: the room from the head's left edge
      // to the line's first part, as tall as that part.
      const clearOfLabel = () => mark.evaluate((el) => {
        const head = el.closest(".step-context");
        const box = head.getBoundingClientRect();
        const first = [...head.children].find((child) => !child.matches(".context-marks") && child.getBoundingClientRect().width).getBoundingClientRect();
        const own = el.getBoundingClientRect();
        return own.right <= box.left || own.left >= first.left || own.bottom <= first.top || own.top >= first.bottom;
      });
      check(`${width} px: the mark stays clear of the Next up label`, await clearOfLabel(), "overlaps it");
      // A crowded head: Updated and a running timer beside the draft (the page's own state, drawn once).
      await page.evaluate((id) => {
        const step = ui.state.queue.find((one) => one.id === id);
        ui.seenText.set(step.id, "older words");
        step.timer = { started_at: new Date().toISOString() };
        render(false);
      }, first);
      const crowded = await mark.evaluate((el) => {
        const own = el.getBoundingClientRect();
        const card = el.closest(".next-card").getBoundingClientRect();
        const others = [...el.closest(".step-context").querySelectorAll(".context-marks > *, .item-title, .prio")]
          .filter((other) => !other.hidden).map((other) => other.getBoundingClientRect())
          .filter((rect) => rect.width && own.left < rect.right && rect.left < own.right && own.top < rect.bottom && rect.top < own.bottom);
        return { overlaps: others.length, inside: own.left >= card.left && own.right <= card.right };
      });
      check(`${width} px: beside Updated and a running timer the mark overlaps nothing and stays in the card`,
        crowded.overlaps === 0 && crowded.inside && await clearOfLabel(), JSON.stringify(crowded));
      const note = card.locator(".composer .unsent-note");
      check(`${width} px: Not sent yet shows by Send`, await note.isVisible() && (await note.textContent()).includes("Not sent yet"), "hidden");
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      const edge = await card.locator(".composer").evaluate((el) => getComputedStyle(el).boxShadow);
      check(`${width} px: away from the box, the box has its accent edge`, / 3px 0px 0px 0px inset/.test(edge), edge);
      await sleep(300);
      const shot = path.join(work, `draft-marker-${width}.png`);
      await card.screenshot({ path: shot, timeout: 30e3 });
      console.error(`  screenshot: ${shot}`);

      await page.reload();
      await card.waitFor({ timeout: 30e3 });
      check(`${width} px: after a reload the mark is there again`, await waitFor(() => mark.isVisible(), Boolean), "hidden");

      const row = page.locator(`.step-row[data-step="${second}"]`).first();
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });
      const rowBox = row.locator(`textarea[data-key="msg:step:${second}"]`);
      await rowBox.click();
      await page.keyboard.type("Later");
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });
      const rowMark = row.locator(".row-line1 .draft-mark");
      check(`${width} px: a collapsed queue row holding a draft shows Draft`,
        await waitFor(() => rowMark.isVisible(), Boolean) && (await rowMark.textContent()).includes("Draft"), "hidden");

      await uncover();
      await box.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Delete");
      check(`${width} px: emptying the box takes the mark and the box's edge away`,
        await mark.isHidden() && (await card.locator(".composer.unsent").count()) === 0, "still shown");
      check(`${width} px: no page errors`, errors.length === 0, errors.join(" | "));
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

// The value `read` gives once `ok` holds it, or its last value after `ms` (5 s unless given).
async function waitFor(read, ok, ms = 5000) {
  const end = Date.now() + ms;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body });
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
