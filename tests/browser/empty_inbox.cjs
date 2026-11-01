// The empty Inbox (SPEC UI-63, NEXT-45; to-do 433). Once the last step is gone, the list at the left still shows
// the Inbox with its count 0 and one "Nothing waiting" row, picked while the card shows the empty Inbox; the card
// shows the sweeper's ideas for a next step under the empty notice, each with Start and Not now. Checks, at 1280 px
// dark and 390 px light:
// - Inbox shows with count 0 and its "Nothing waiting" row is picked (sel, aria-current) and names the ideas;
// - the card lists the ideas the agent put, in its order;
// - Not now takes an idea off the card and the agent's listing shows it put aside;
// - Start takes an idea off, makes a to-do with its text, and the list shows that to-do;
// - picking another item and then the "Nothing waiting" row brings the empty Inbox back, picked;
// - no page errors.
// Screenshots go to the work folder.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs) and
// drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/empty_inbox.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

const PLAYWRIGHT = process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = process.env.BROWSER_EXECUTABLE || path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "sweep", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const IDEAS = [
  { text: "Review Tony's dating pool PR", why: "It has waited on you since Thursday.", project: "" },
  { text: "Write the vision memo", why: "", project: "" },
  { text: "Close the stale eval tickets", why: "Three of them are done.", project: "" },
];

async function main() {
  const work = workFolder("cockpit-empty-inbox-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const user = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const call = async (who, method, url, body) => {
      const response = await fetch(`${info.origin}${url}`, { method, headers: who, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status} ${await response.text()}`);
      return response.json();
    };
    // Empty the queue and ready next on the copy, so the Inbox is empty.
    let state = await call(user, "GET", "/api/state");
    for (const step of [...state.queue, ...state.ready_next]) await call(user, "POST", `/api/steps/${step.id}/dismiss`, {});
    state = await call(user, "GET", "/api/state");
    console.error(`  queue ${state.queue.length}, ready next ${state.ready_next.length} after dismissing`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const views = [{ name: "desktop-dark", width: 1280, height: 900, scheme: "dark" }, { name: "phone-light", width: 390, height: 844, scheme: "light" }];
    for (const view of views) {
      // Each view puts its own ideas: a put leaves out the ones started or put aside before.
      const ideas = IDEAS.map((idea) => ({ ...idea, text: `${idea.text} (${view.name})` }));
      const [tony, memo] = ideas.map((idea) => idea.text);
      await call(AGENT, "PUT", "/api/ideas", { ideas });
      const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, colorScheme: view.scheme });
      await context.setExtraHTTPHeaders({ cookie: user.cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(30e3);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`, { timeout: 60e3 });
      await page.locator(".ideas .idea").first().waitFor();
      await sleep(500);

      const sidebar = () => page.evaluate(() => {
        const empty = document.querySelector(".sidebar-list li.inbox-empty");
        const group = empty && empty.closest(".sidebar-group");
        const count = group && group.querySelector(".group-count");
        const row = empty && empty.querySelector(".side-row");
        return {
          shown: Boolean(empty),
          picked: Boolean(empty && empty.classList.contains("sel")),
          current: row ? row.getAttribute("aria-current") : null,
          count: count ? count.textContent.trim() : null,
          age: empty && empty.querySelector(".sidebar-age") ? empty.querySelector(".sidebar-age").textContent.trim() : null,
          otherPicked: document.querySelectorAll(".sidebar-list li.sel:not(.inbox-empty)").length,
        };
      });
      const ideasShown = () => page.$$eval(".ideas .idea .idea-text", (nodes) => nodes.map((node) => node.textContent.trim()));

      // On a phone the list sits behind the menu; its contents are in the DOM all the same.
      const start = await sidebar();
      check(`${view.name}: Inbox shows with count 0 and its "Nothing waiting" row is picked`,
        start.shown && start.picked && start.count === "0" && start.otherPicked === 0, JSON.stringify(start));
      check(`${view.name}: the "Nothing waiting" row names the ideas`, start.age === "3 ideas", JSON.stringify(start));
      const listed = await ideasShown();
      check(`${view.name}: the card lists the ideas in the agent's order`, JSON.stringify(listed) === JSON.stringify(ideas.map((idea) => idea.text)), JSON.stringify(listed));
      await page.screenshot({ path: path.join(work, `empty-inbox-${view.name}.png`), fullPage: true });
      state = await call(user, "GET", "/api/state");

      await page.locator(".idea", { hasText: memo }).getByRole("button", { name: "Not now" }).click();
      await sleep(700);
      const listing = await call(AGENT, "GET", "/api/ideas");
      check(`${view.name}: Not now takes the idea off and the sweeper sees it put aside`,
        !(await ideasShown()).includes(memo) && listing.set_aside[0].text === memo && listing.set_aside[0].how === "set aside",
        JSON.stringify({ shown: await ideasShown(), aside: listing.set_aside[0] }));

      const before = new Set(state.items.map((item) => item.id));
      await page.locator(".idea", { hasText: tony }).getByRole("button", { name: "Start" }).click();
      await sleep(1500);
      state = await call(user, "GET", "/api/state");
      const todo = state.items.find((item) => !before.has(item.id) && item.title === tony && item.key.startsWith("todo-"));
      check(`${view.name}: Start takes the idea off and makes a to-do with its text`,
        !(await ideasShown()).includes(tony) && Boolean(todo), JSON.stringify({ shown: await ideasShown(), todo: todo && todo.key }));
      const inList = todo && (await page.locator(`.sidebar-list li[data-item="${todo.id}"]`).count()) > 0;
      check(`${view.name}: the list shows the new to-do`, Boolean(inList), JSON.stringify(todo && todo.id));

      if (view.width >= 600 && todo) {
        // The new to-do's group (Busy) may be folded.
        await page.evaluate((id) => { const details = document.querySelector(`.sidebar-list li[data-item="${id}"]`).closest("details"); if (details) details.open = true; }, todo.id);
        await page.locator(`.sidebar-list li[data-item="${todo.id}"] > .side-row`).click();
        await sleep(500);
        const away = await sidebar();
        check(`${view.name}: picking an item unpicks the "Nothing waiting" row`, away.shown && !away.picked && away.current === null, JSON.stringify(away));
        await page.locator(".sidebar-list li.inbox-empty > .side-row").click();
        await sleep(500);
        const back = await sidebar();
        check(`${view.name}: the "Nothing waiting" row brings the empty Inbox back, picked`,
          back.picked && back.current === "true" && (await page.locator(".ideas .idea").count()) === 1, JSON.stringify(back));
        await page.locator(".sidebar").screenshot({ path: path.join(work, `empty-inbox-${view.name}-sidebar.png`) });
      }
      check(`${view.name}: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
    console.error(`  screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
  }
  const failed = results.filter((result) => !result.ok);
  console.error(failed.length ? `${failed.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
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
