// A plain to-do carries no tag of its own (SPEC CONTROL-16, to-do 474: "I don't really understand or use the todo
// tag let's remove it"); one added with Fire and forget keeps its tag (CONTROL-24). Checks, on the main page at
// 1280 px and on /classic at 1280 and 390 px:
// - a plain to-do the user added shows no "To-do" chip on its step, and no "To-do" chip shows anywhere;
// - a Fire and forget to-do's step shows its "Fire and forget" chip;
// - the page has no page errors.
// Saves a screenshot per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/todo_tag.cjs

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
const TOKEN = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "todo-tag-test" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = workFolder("todo-tag-");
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

    const copied = await user("GET", "/api/state");
    await Promise.all([...copied.queue, ...copied.ready_next, ...copied.snoozed].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
    const run = Date.now();
    const add = async (title, fireAndForget, score) => {
      const item = await user("POST", "/api/items/add", { text: `${title} ${run}`, part: null, pinned: false, fire_and_forget: fireAndForget });
      const answer = await agent("POST", "/api/steps", {
        item_id: item.id, need: `define-${run}`, ask: `${title}?`, score, session_id: SESSION_B, body: "Say what done looks like.",
      });
      return { item: item.id, step: answer.step.id };
    };
    const plain = await add("Renew the passport", false, 100);
    const fire = await add("Fix the photo cropper", true, 95);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [pagePath, width] of [["/", 1280], ["/classic", 1280], ["/classic", 390]]) {
      const at = `${pagePath} at ${width} px`;
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}${pagePath}`);
      await page.waitForSelector(`[data-step="${plain.step}"]`, { timeout: 30e3 });
      await sleep(1500);
      const chips = (selector) => page.$$eval(`${selector} .chip-words`, (nodes) => nodes.map((node) => node.textContent.trim()));
      // Next up, the one open card, holds each step in turn.
      for (const [step, want, label] of [[plain.step, false, "plain to-do"], [fire.step, true, "Fire and forget"]]) {
        await page.locator(`[data-step="${step}"]`).first().click({ position: { x: 40, y: 12 } });
        await sleep(800);
        const words = await chips(`[data-step="${step}"]`);
        check(`${at}: ${label} step ${want ? "keeps its tag" : "shows no To-do tag"}`,
          want ? words.includes("Fire and forget") : !words.includes("To-do"), words.join(", ") || "no tags");
        await page.screenshot({ path: path.join(work, `todo-tag-${pagePath === "/" ? "main" : "classic"}-${width}-${step}.png`) });
      }
      const anywhere = await page.$$eval(".chip-words", (nodes) => nodes.filter((node) => node.textContent.trim() === "To-do").length);
      check(`${at}: no To-do tag anywhere on the page`, anywhere === 0, `${anywhere} found`);
      await page.screenshot({ path: path.join(work, `todo-tag-${pagePath === "/" ? "main" : "classic"}-${width}.png`), fullPage: false });
      check(`${at}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
  }
  const failed = results.filter((result) => !result.ok).length;
  console.error(`${results.length - failed}/${results.length} passed; screenshots in ${work}`);
  process.exitCode = failed ? 1 : 0;
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body });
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
