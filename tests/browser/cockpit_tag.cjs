// Cockpit's own work carries a clear tag (SPEC UI-43, feedback 350): an item whose project is Cockpit, and each of
// its steps, shows the Cockpit tag (the header's key in small, the jet on amber, and the word). Checks, at phone and
// desktop width in the light and the dark theme:
// - a session's put of "Cockpit" stores the project as "cockpit";
// - the tag is in the Next up card's head, on a collapsed queue row and on the item's row in the work list, whole
//   (not cut by an ellipsis) and inside its card;
// - a step and an item of other work carry none;
// - its amber key is painted, unlike the tag's own ground;
// - the page does not scroll sideways, and has no page errors.
// Saves a screenshot of the top of the page per width and theme in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check and exits 1 when one failed. A run takes about half a
// minute.
//
// Usage, from the checkout: node tests/browser/cockpit_tag.cjs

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
const TOKEN = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "cockpit-tag-test" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-tag-"));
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
    const put = async (slug, title, project, score) => {
      const key = `note:${slug}-${run}`;
      const item = await agent("PUT", "/api/items", { key, title, project, priority: "urgent" });
      const answer = await agent("POST", "/api/steps", {
        item_key: key, need: `${slug}-${run}`, ask: `${title}?`, score, session_id: SESSION_B, body: "Say yes or no.",
      });
      return { item, step: answer.step.id };
    };
    const tool = await put("tag-tool", "Tag the tool's work", "Cockpit", 100);
    const toolQueued = await put("tag-tool-two", "Tighter card spacing", "cockpit", 95);
    const other = await put("tag-other", "Merge the scorer fix", "algo", 90);
    // Items with no step: the work list shows them as rows, with agents.
    const resting = (slug, title, project) => agent("PUT", "/api/items", {
      key: `note:${slug}-${run}`, title, project, stage: "building", waiting_on: [{ kind: "agent", who: SESSION_B }], sessions: [SESSION_B],
    });
    const toolWork = await resting("tag-tool-work", "Explain the Run key", "cockpit");
    const otherWork = await resting("tag-other-work", "Refit the ranker", "algo");
    check("a put of \"Cockpit\" stores the project as cockpit", tool.item.project === "cockpit", tool.item.project);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, height, scheme] of [[390, 844, "light"], [390, 844, "dark"], [1280, 900, "light"], [1280, 900, "dark"]]) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
      const at = `${width} px, ${scheme}`;
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const card = page.locator(`#next [data-step="${tool.step}"]`).first();
      // The first drawing can take a while on a busy devbox.
      await card.waitFor({ timeout: 30e3 });
      await page.screenshot({ path: path.join(work, `cockpit-tag-${width}-${scheme}.png`) });

      const headTag = card.locator(".step-context .chip.cockpit");
      check(`${at}: Next up's head shows the Cockpit tag`, await headTag.count() === 1 && await shows(headTag, ".next-card"), await describe(headTag));
      const toolRow = page.locator(`#queue .step-row[data-step="${toolQueued.step}"]`).first();
      const otherRow = page.locator(`#queue .step-row[data-step="${other.step}"]`).first();
      const rowTag = toolRow.locator(".chip.cockpit");
      check(`${at}: a collapsed queue row of Cockpit work shows the tag`, await rowTag.count() === 1 && await shows(rowTag, ".step-row"), await describe(rowTag));
      check(`${at}: a queue row of other work shows none`, await otherRow.count() === 1 && await otherRow.locator(".chip.cockpit").count() === 0,
        `${await otherRow.count()} rows`);
      const workTag = page.locator(`#work .row[data-item="${toolWork.id}"] .chip.cockpit`).first();
      const otherRow2 = page.locator(`#work .row[data-item="${otherWork.id}"]`).first();
      check(`${at}: the item's row in the work list shows the tag`, await workTag.count() === 1 && await shows(workTag, ".row"), await describe(workTag));
      check(`${at}: other work's row in the work list shows none`, await otherRow2.count() === 1 && await otherRow2.locator(".chip.cockpit").count() === 0,
        `${await otherRow2.count()} rows`);
      const paint = await headTag.evaluate((el) => {
        const key = getComputedStyle(el.querySelector(".cockpit-mark")).backgroundColor;
        const ground = getComputedStyle(el.closest(".next-card")).backgroundColor;
        const canvas = document.createElement("canvas").getContext("2d");
        const rgb = (colour) => { canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        return { key: rgb(key), ground: rgb(ground), jet: getComputedStyle(el.querySelector(".cockpit-mark"), "::after").maskImage !== "none" };
      });
      check(`${at}: the tag's amber key with the jet stands out from the card`,
        paint.jet && paint.key[0] - paint.key[2] >= 80 && distance(paint.key, paint.ground) >= 80, JSON.stringify(paint));
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${at}: the page does not scroll sideways`, wide <= 0, `${wide} px too wide`);
      check(`${at}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
    console.error(`screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

// Whether the tag shows whole inside its `holder`: visible, its words not cut by an ellipsis, and within the
// holder's left and right edges.
function shows(tag, holder) {
  return tag.evaluate((el, selector) => {
    const own = el.getBoundingClientRect();
    const box = el.closest(selector).getBoundingClientRect();
    const words = el.querySelector(".chip-words");
    return own.width > 0 && el.scrollWidth <= el.clientWidth + 1 && words.scrollWidth <= words.clientWidth + 1
      && words.textContent === "Cockpit" && own.left >= box.left && own.right <= box.right;
  }, holder);
}

async function describe(tag) {
  if (await tag.count() === 0) return "no tag";
  return tag.first().evaluate((el) => JSON.stringify({ box: el.getBoundingClientRect(), scroll: el.scrollWidth, client: el.clientWidth }));
}

// How far apart two sRGB colours are, 0 to 441.
function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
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
