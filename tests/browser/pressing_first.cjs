// Urgent work first (SPEC RANK-17). On a copy of the live database, puts a step on a new high-priority item and a
// finish step on a new normal one, then checks that the page's queue lists, top to bottom: the steps the user
// took, then the steps on urgent or high-priority work, then the steps agents returned (feedback 334), then finish
// steps, then the rest by rank, and that the new high-priority step holds a place.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/pressing_first.cjs
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "pressing-first", "content-type": "application/json" };

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-pressing-first-"));
  const server = spawn(path.join(__dirname, "..", "..", ".venv", "bin", "python"), [path.join(__dirname, "serve_preview.py"), work],
    { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const headers = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const call = async (who, method, url, body) => {
      const response = await fetch(`${info.origin}${url}`, { method, headers: who, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status} ${await response.text()}`);
      return response.json();
    };
    const stamp = Date.now();
    const highKey = `note:pressing-first-high-${stamp}`;
    await call(AGENT, "PUT", "/api/items", { key: highKey, title: "Pressing first: high", stage: "building", sessions: [SESSION_B] });
    const high = await call(headers, "GET", `/api/state`).then((state) => state.items.find((item) => item.key === highKey));
    await call(headers, "PATCH", `/api/items/${high.id}`, { priority: "high" });
    const highStep = (await call(AGENT, "POST", "/api/steps", { item_key: highKey, need: "decide", ask: "Pressing first: a high-priority ask", session_id: SESSION_B, score: 5 })).step;
    const doneKey = `note:pressing-first-done-${stamp}`;
    await call(AGENT, "PUT", "/api/items", { key: doneKey, title: "Pressing first: done", stage: "building", sessions: [SESSION_B] });
    await call(AGENT, "PUT", "/api/items", { key: doneKey, stage: "done", note: "Shipped." });

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" });
    await context.setExtraHTTPHeaders({ cookie: headers.cookie });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${info.origin}/`);
    await page.locator("#queue [data-step]").first().waitFor();
    const seen = await page.evaluate(() => {
      const ids = [...document.querySelectorAll("#next [data-step], #queue [data-step]")]
        .filter((el) => !el.parentElement.closest("[data-step]"))
        .map((el) => Number(el.dataset.step));
      const byId = new Map(ui.state.queue.map((step) => [step.id, step]));
      const items = new Map(ui.state.items.map((item) => [item.id, item]));
      return [...new Set(ids)].filter((id) => byId.has(id)).map((id) => {
        const step = byId.get(id);
        const item = items.get(step.item_id) || {};
        const taken = Boolean(step.taken_at) && step.taken_at === step.queued_at;
        const finish = step.need === "complete" || step.need === "close";
        const pressing = !finish && (item.priority === "urgent" || item.priority === "high");
        return { id, taken: taken && !step.returned, returned: taken && Boolean(step.returned), finish, pressing, rank: step.rank };
      });
    });
    console.error(`  queue as shown: ${seen.map((s) => `${s.id}${s.taken ? "T" : s.pressing ? "P" : s.returned ? "R" : s.finish ? "F" : ""}`).join(" ")}`);
    const tier = (s) => (s.taken ? 0 : s.pressing ? 1 : s.returned ? 2 : s.finish ? 3 : 4);
    const tiers = seen.map(tier);
    check("own takes, then urgent or high, then agent-returned, then finish, then the rest", tiers.every((t, i) => i === 0 || tiers[i - 1] <= t), tiers.join(","));
    check("the new high-priority step holds a place", seen.some((s) => s.id === highStep.id), seen.map((s) => s.id).join(","));
    check("no page errors", errors.length === 0, errors.join("; "));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  if (results.some((r) => !r.ok)) process.exitCode = 1;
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
