// The step card's reminder of what the user said (NEXT-52, to-do 582). The user hands a step off with a question,
// the session rewrites the step to answer it and gives it back, and then the user sends the session a second message
// on the item, which the session has not answered on the step yet. The card's "You" line must still quote the first
// question, the one the step's text answers; the second message stays in the full history.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs) and
// drives a headless Chromium. Prints one line per check and exits 1 when one failed. Screenshots go to the folder
// given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/answered_message.cjs [screenshot folder]

"use strict";

const { spawn, spawnSync } = require("node:child_process");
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
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "answered-message-test", "content-type": "application/json" };
const FIRST = "Which machine, if not my devbox?";
const SECOND = "Then move the Codex accounts to other machines too, and any non-LLM work.";
// Runs one SQL statement on the copied database; `:now` is now, to the second, and `:ago` two minutes before.
const RUN_SQL = `
import sqlite3, sys
from datetime import datetime, timedelta, timezone
at = datetime.now(timezone.utc)
now, ago = (t.strftime("%Y-%m-%dT%H:%M:%SZ") for t in (at, at - timedelta(minutes=2)))
conn = sqlite3.connect(sys.argv[1])
conn.execute(sys.argv[2], {"now": now, "ago": ago, "a": sys.argv[3], "b": sys.argv[4]})
conn.commit()
`;

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-answered-message-");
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

    // The copied database's open steps are snoozed and its timer paused, so this run's step is the one on the page.
    const copied = await user("GET", "/api/state");
    if (copied.timer) await user("POST", `/api/steps/${copied.timer.step_id}/timer/pause`);
    await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));

    const key = `note:answered-message-${Date.now()}`;
    const item = await agent("PUT", "/api/items", { key, title: "Move work off devbox", priority: "urgent", sessions: [SESSION_B] });
    const step = { item_key: key, need: "decide:machine", session_id: SESSION_B, score: 100 };
    const put = await agent("POST", "/api/steps", { ...step, ask: "sign in on the large machine?", body: "The devbox is full." });
    const id = put.step.id;

    // The first question reaches the session, which answers it on the step two minutes ago and gives the step back.
    const handed = await user("POST", `/api/steps/${id}/hand-off`, { text: FIRST });
    const sent = sql(work, "UPDATE messages SET state = 'sent', sent_at = :ago, take_back_until = NULL WHERE id = :a", String(handed.id), "");
    check("the first question is marked sent", sent.status === 0, sent.stderr);
    await agent("POST", "/api/steps", { ...step, ask: "ff-run-1, not the devbox; sign in there?", body: "ff-run-1 is the large machine: 32 cores, idle since Monday." });
    await agent("POST", `/api/steps/${id}/return`, {});
    sql(work, "UPDATE step_versions SET at = :ago WHERE step_id = :a", String(id), "");
    // Then the user sends the session a second message on the item, which reaches it now.
    const second = await user("POST", "/api/messages", { text: SECOND, target: { item_id: item.id, session_id: SESSION_B } });
    sql(work, "UPDATE messages SET state = 'sent', sent_at = :now, take_back_until = NULL WHERE id = :a", String(second.id), "");
    await user("POST", `/api/steps/${id}/timer/start`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [390, "light"]]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      await page.goto(`${info.origin}/classic`);
      const card = page.locator(`[data-step="${id}"]`).first();
      const said = card.locator(".fold-said");
      await said.waitFor();
      const words = await said.innerText();
      const at = `${width} ${scheme}`;
      check(`${at}: the You line quotes the question the step answers`, words.includes("Which machine"), words);
      check(`${at}: the You line leaves out the later message`, !words.includes("Codex accounts"), words);
      await card.locator(".fold-all > summary").click();
      const history = await card.locator(".fold-all").innerText();
      check(`${at}: the full history still has the later message`, history.includes("Codex accounts"), history.slice(0, 300));
      await card.locator(".fold-all > summary").click();
      if (width < 500) {
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(`${at}: nothing scrolls sideways`, sideways <= 0, `${sideways}px wider`);
      }
      if (shots) await card.screenshot({ path: path.join(shots, `answered-message-${width}-${scheme}.png`) });
      check(`${at}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
    await user("POST", `/api/steps/${id}/timer/pause`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

function sql(work, statement, a, b) {
  return spawnSync(PYTHON, ["-c", RUN_SQL, path.join(work, "cockpit.db"), statement, a, b], { encoding: "utf8" });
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
  throw new Error("the harness did not come up within 60 s");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
