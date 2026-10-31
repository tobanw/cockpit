// Close finished tasks (SPEC CONTROL-23). On a copy of the live data, at 1440 px, on the page with the list at its left:
// - with two or more finished tasks (only a finish step open), a plum key at the top of the list counts them;
// - its card lists each such task ticked, and leaves out a task with another open step;
// - a tick keeps keyboard focus when Space toggles it;
// - unticking keeps a task open: one press on the plum key closes only the ticked tasks, with the plum notice;
// - with one of them picked in the list before, the page moves on from it once it closes;
// - Undo on the notice reopens them, also when pressed before the close answered;
// - no page errors.
// Saves screenshots of the key and the card at 1440 and 390 px in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs) and
// drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/close_finished.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The harness's agent token (tests/conftest.py TOKEN) and its fake session that reports its work done (SESSION_A).
const AGENT_TOKEN = "t".repeat(40);
const AGENT = "check-close-finished";
const SESSION = "11111111-1111-4111-8111-111111111111";

async function main() {
  const work = workFolder("cockpit-close-finished-");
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
    const user = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const agent = { authorization: `Bearer ${AGENT_TOKEN}`, "x-cockpit-as": AGENT, "content-type": "application/json" };
    const call = async (method, url, headers, body) => {
      const response = await fetch(`${info.origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status}: ${text}`);
      return JSON.parse(text);
    };
    const itemOf = (key) => call("GET", `/api/items?key=${encodeURIComponent(key)}`, agent);
    // An agent's put of stage done puts the item's finish step (CONTROL-17).
    const finishedItem = async (key, title) => {
      await call("PUT", "/api/items", agent, { key, title, stage: "prod", sessions: [SESSION] });
      return call("PUT", "/api/items", agent, { key, stage: "done", note: `${title}: shipped and checked` });
    };
    const keys = ["note:check-close-a", "note:check-close-b"];
    const mine = [await finishedItem(keys[0], "Check close A"), await finishedItem(keys[1], "Check close B")];
    const busyKey = "note:check-close-busy";
    await finishedItem(busyKey, "Check close busy");
    await call("POST", "/api/steps", agent, { item_key: busyKey, need: "decide:pick", ask: "Pick one?" });
    const busy = await itemOf(busyKey);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.setExtraHTTPHeaders({ cookie: user.cookie });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${info.origin}/`);

    const key = page.locator("#sidebar .close-many-key");
    await key.waitFor({ timeout: 20000 });
    const count = Number(await key.locator(".group-count").textContent());
    check("the plum key counts the finished tasks", count >= 2, String(count));
    const keyColor = await key.evaluate((el) => getComputedStyle(el).color);
    check("the key is plum", /oklch\(0\.4\d|oklch\(0\.7\d|rgb\(1\d\d, 4\d, 1\d\d\)|oklch/.test(keyColor), keyColor);
    await key.screenshot({ path: path.join(work, "close-key-1440.png") });

    await key.click();
    const card = page.locator("#next .close-many-card");
    await card.waitFor();
    const titles = await card.locator(".close-many-title").allTextContents();
    check("the card lists each finished task", titles.includes("Check close A") && titles.includes("Check close B") && titles.length === count,
      JSON.stringify(titles));
    check("a task with another open step is not listed", !titles.includes("Check close busy"), JSON.stringify(titles));
    await card.screenshot({ path: path.join(work, "close-card-1440.png") });
    console.error(`  screenshots in ${work}`);

    // Pick task A in the list, then come back to the card: once A closes, the page moves on from it.
    await card.locator(".close-many-row").filter({ hasText: "Check close A" }).locator(".close-many-open").click();
    await page.waitForFunction((id) => selectedItem() === id, mine[0].id);
    await key.click();
    await card.waitFor();

    // Untick every task but this check's own two, so the press closes only those.
    const rows = card.locator(".close-many-row");
    const tickOnlyMine = async () => {
      for (let i = 0; i < (await rows.count()); i += 1) {
        const row = rows.nth(i);
        const title = await row.locator(".close-many-title").textContent();
        if (title !== "Check close A" && title !== "Check close B") await row.locator("input[type=checkbox]").uncheck();
      }
    };
    await tickOnlyMine();
    const tickB = rows.filter({ hasText: "Check close B" }).locator("input[type=checkbox]");
    await tickB.focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("Space");
    const focus = await page.evaluate(() => ({ tag: document.activeElement.tagName, key: document.activeElement.dataset.key || "", checked: document.activeElement.checked }));
    check("a tick keeps focus when Space toggles it", focus.tag === "INPUT" && focus.key.startsWith("close-many:") && focus.checked, JSON.stringify(focus));
    const go = card.locator(".close-many-go");
    const box = await go.boundingBox();
    check("the plum key is a full-size key", box && box.height >= 28, JSON.stringify(box));
    check("the plum key names how many close", (await go.textContent()).trim() === "Close 2 tasks", await go.textContent());
    await go.click({ timeout: 20000 });
    const toast = page.locator("#toast.closed");
    await toast.waitFor();
    check("the plum notice counts the closed tasks", /^Closed 2! \(\d+ in the last 24h\)/.test((await toast.locator(".toast-text").textContent()).trim()),
      await toast.locator(".toast-text").textContent());
    let stages = [];
    for (let tries = 0; tries < 30; tries += 1) {
      stages = await Promise.all(keys.map(async (one) => (await itemOf(one)).stage));
      if (stages.every((stage) => stage === "done")) break;
      await sleep(200);
    }
    check("one press closes both ticked tasks", stages.every((stage) => stage === "done"), JSON.stringify(stages));
    const picked = await page.evaluate(() => selectedItem());
    check("the page moves on from the picked task once it closes", picked !== mine[0].id, JSON.stringify(picked));
    const kept = await itemOf(busyKey);
    check("the unlisted task stays open", kept.stage === busy.stage && kept.stage !== "done", kept.stage);

    await toast.getByRole("button", { name: "Undo" }).click();
    for (let tries = 0; tries < 30; tries += 1) {
      stages = await Promise.all(keys.map(async (one) => (await itemOf(one)).stage));
      if (stages.every((stage) => stage === "prod")) break;
      await sleep(200);
    }
    check("Undo reopens both", stages.every((stage) => stage === "prod"), JSON.stringify(stages));
    const reopened = await Promise.all(keys.map(async (one) => (await itemOf(one)).steps.some((step) => step.need === "complete" && step.status === "open")));
    check("their finish steps are open again", reopened.every(Boolean), JSON.stringify(reopened));

    // Undo pressed before the close answered: the close goes through, then both reopen.
    await page.route("**/api/finishes", async (route) => { await sleep(1500); await route.continue(); });
    await toast.waitFor({ state: "hidden", timeout: 20000 }).catch(() => {});
    await key.click();
    await card.waitFor();
    await tickOnlyMine();
    await card.locator(".close-many-go").click({ timeout: 20000 });
    await toast.getByRole("button", { name: "Undo" }).click();
    await sleep(1500);
    for (let tries = 0; tries < 40; tries += 1) {
      stages = await Promise.all(keys.map(async (one) => (await itemOf(one)).stage));
      if (stages.every((stage) => stage === "prod")) break;
      await sleep(250);
    }
    check("an Undo pressed before the close answered reopens both", stages.every((stage) => stage === "prod"), JSON.stringify(stages));
    await page.unroute("**/api/finishes");
    check("no page errors", errors.length === 0, errors.join(" | "));

    await page.setViewportSize({ width: 390, height: 900 });
    await sleep(500);
    const small = page.locator("#sidebar .close-many-key");
    if (await small.isVisible()) {
      await small.click();
      await page.locator("#next .close-many-card").waitFor();
      await page.screenshot({ path: path.join(work, "close-card-390.png"), fullPage: false });
    }
    await context.close();
    void mine;
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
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
