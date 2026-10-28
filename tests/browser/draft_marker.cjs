// A step holding an unsent draft (SPEC NEXT-39, feedback 345, 346, 349): the step shows plainly that words wait in
// its box. Checks, at phone and desktop width in the light theme and at desktop width in the dark, on a step in
// Next up and one in the queue:
// - no mark and no corner while the box is empty;
// - typing shows "Unsent draft" in the card's head at once, and "Not sent yet" by Send;
// - beside Updated and a running timer the mark overlaps nothing and stays in the card;
// - the whole box holding the draft is blue, clearly unlike the card and an empty box, with a small blue triangle
//   in its top right corner that covers none of its controls, while typing and away from it; its words keep the
//   text colour and weight (feedback 346: no blue text);
// - an expanded queue row's box holding a draft is marked the same;
// - after a reload the mark is there again;
// - a collapsed queue row whose step holds a draft shows "Draft";
// - emptying the box takes the mark, the colour and the corner away;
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
    for (const [width, height, scheme] of [[390, 844, "light"], [1280, 900, "light"], [1280, 900, "dark"]]) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
      const at = `${width} px, ${scheme}`;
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

      check(`${at}: no mark while the box is empty`, (await mark.count()) === 1 && await mark.isHidden(), `${await mark.count()} marks`);
      const empty = await boxLook(box);
      await box.click();
      await page.keyboard.type("A call per pair would be 2 M calls");
      check(`${at}: typing shows Unsent draft in the head at once`,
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
      check(`${at}: the mark stays clear of the Next up label`, await clearOfLabel(), "overlaps it");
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
      check(`${at}: beside Updated and a running timer the mark overlaps nothing and stays in the card`,
        crowded.overlaps === 0 && crowded.inside && await clearOfLabel(), JSON.stringify(crowded));
      const note = card.locator(".composer .unsent-note");
      check(`${at}: Not sent yet shows by Send`, await note.isVisible() && (await note.textContent()).includes("Not sent yet"), "hidden");
      // The whole box is marked blue while typing and away from it: a blue fill clearly unlike the card's and an
      // empty box's, and the blue corner. Its words keep the text's look (feedback 346, 349).
      const plain = (look) => Boolean(look) && distance(look.text, empty.text) < 2 && look.weight === empty.weight && look.same;
      const marked = (look, paint) => plain(look) && distance(look.bg, look.card) >= 25 && distance(look.bg, empty.bg) >= 25
        && look.bg[2] - look.bg[0] >= 20 && blueCorner(look.corner, paint, look.bg);
      check(`${at}: an empty box has no corner mark`, empty.corner === null, JSON.stringify(empty));
      const typing = await boxLook(box);
      const typingPaint = await cornerPaint(page, box);
      check(`${at}: while typing, the box is blue with a blue corner at its top right, and its words keep the text colour`,
        marked(typing, typingPaint), JSON.stringify({ empty, typing, typingPaint }));
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      const away = await boxLook(box);
      const awayPaint = await cornerPaint(page, box);
      check(`${at}: away from the box, it stays marked`, marked(away, awayPaint), JSON.stringify({ empty, away, awayPaint }));
      await sleep(300);
      const shot = path.join(work, `draft-marker-${width}-${scheme}.png`);
      await card.screenshot({ path: shot, timeout: 30e3 });
      console.error(`  screenshot: ${shot}`);

      await page.reload();
      await card.waitFor({ timeout: 30e3 });
      check(`${at}: after a reload the mark is there again`, await waitFor(() => mark.isVisible(), Boolean), "hidden");

      const row = page.locator(`.step-row[data-step="${second}"]`).first();
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });
      const rowBox = row.locator(`textarea[data-key="msg:step:${second}"]`);
      await rowBox.click();
      await page.keyboard.type("Later");
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });
      const rowMark = row.locator(".row-line1 .draft-mark");
      check(`${at}: a collapsed queue row holding a draft shows Draft`,
        await waitFor(() => rowMark.isVisible(), Boolean) && (await rowMark.textContent()).includes("Draft"), "hidden");
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });
      const rowLook = await boxLook(rowBox);
      const rowPaint = rowLook && await cornerPaint(page, rowBox);
      check(`${at}: an open queue row's box holding a draft is marked the same`,
        plain(rowLook) && distance(rowLook.bg, away.bg) < 2 && blueCorner(rowLook.corner, rowPaint, rowLook.bg),
        JSON.stringify({ rowLook, rowPaint, away }));
      await row.locator(".row-head").click({ position: { x: 4, y: 4 } });

      await uncover();
      await box.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Delete");
      const emptied = await boxLook(box);
      check(`${at}: emptying the box takes the mark, the box's colour and its corner away`,
        await mark.isHidden() && (await card.locator(".composer.drafted").count()) === 0
          && plain(emptied) && distance(emptied.bg, empty.bg) < 2 && emptied.corner === null, JSON.stringify(emptied));
      check(`${at}: no page errors`, errors.length === 0, errors.join(" | "));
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

// A reply box's look once it is on the page, or null if it does not settle within 5 s: the fill the eye sees in
// its box and in the card under it (every fill beneath painted first, so a transparent box shows what is under
// it), and the colour and weight of the words as drawn (the editor's lines, and the text box itself when it
// shows). Colours are sRGB from a canvas, so that any CSS colour compares.
function boxLook(area) {
  return waitFor(() => area.evaluate((el) => {
    const box = el.isConnected && el.closest(".composer");
    if (!box) return null;
    const paint = document.createElement("canvas").getContext("2d");
    const over = (colours) => {
      paint.fillStyle = "#fff";
      paint.fillRect(0, 0, 1, 1);
      for (const colour of colours) {
        paint.fillStyle = colour;
        paint.fillRect(0, 0, 1, 1);
      }
      return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const seen = (node) => {
      const fills = [];
      for (let at = node; at; at = at.parentElement) fills.unshift(getComputedStyle(at).backgroundColor);
      return over(fills);
    };
    const drawn = [...box.querySelectorAll(".cm-line"), el].filter((node) => node.getBoundingClientRect().width > 0)
      .map((node) => getComputedStyle(node));
    if (!drawn.length || !drawn[0].fontWeight) return null;
    // The corner mark (the box's ::after): its colour, size, and whether it sits in the box's top right corner
    // clear of the box's controls (the target, the comments above, the foot's keys).
    const after = getComputedStyle(box, "::after");
    const frame = box.getBoundingClientRect();
    const size = parseFloat(after.width) || 0;
    const spot = { left: frame.right - size, right: frame.right, top: frame.top, bottom: frame.top + size };
    const controls = [...box.querySelectorAll(".composer-target > *, .composer-foot > *, .pending-comments")]
      .map((node) => node.getBoundingClientRect()).filter((rect) => rect.width > 0);
    const covers = controls.filter((rect) => rect.left < spot.right && spot.left < rect.right && rect.top < spot.bottom && spot.top < rect.bottom);
    return {
      bg: seen(box),
      card: seen(box.closest(".card, .step-row")),
      text: over([drawn[0].color]),
      weight: drawn[0].fontWeight,
      same: drawn.every((style) => style.color === drawn[0].color && style.fontWeight === drawn[0].fontWeight),
      corner: after.content !== "none" && after.position === "absolute" ? {
        colour: over([after.backgroundColor]),
        size,
        atCorner: after.top === "0px" && after.right === "0px",
        covers: covers.length,
      } : null,
    };
  }), Boolean);
}

// A corner mark that shows: blue, at least 10 px, in the box's top right corner, covering none of its controls,
// and painted there: the screen 3 px in from the corner is blue and unlike the box's fill (`paint`, from cornerPaint).
function blueCorner(corner, paint, fill) {
  return Boolean(corner) && corner.colour[2] - corner.colour[0] >= 60 && corner.size >= 10 && corner.atCorner && corner.covers === 0
    && paint[2] - paint[0] >= 60 && distance(paint, fill) >= 60;
}

// The colour on screen 3 px in from the top right corner of the box holding `area`, from a screenshot, so a
// corner hidden by opacity, clipping or overflow reads as the fill under it. The box's top is scrolled into view
// first, as a screenshot holds only what the window shows.
async function cornerPaint(page, area) {
  const frame = await area.evaluate((el) => {
    const box = el.closest(".composer");
    box.scrollIntoView({ block: "center" });
    const rect = box.getBoundingClientRect();
    return { x: rect.right, y: rect.top };
  });
  const shot = await page.screenshot({ clip: { x: frame.x - 4, y: frame.y + 2, width: 1, height: 1 }, scale: "css" });
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const paint = document.createElement("canvas").getContext("2d");
    paint.drawImage(image, 0, 0);
    return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, shot.toString("base64"));
}

// How far apart two sRGB colours are, 0 to 441.
function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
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
