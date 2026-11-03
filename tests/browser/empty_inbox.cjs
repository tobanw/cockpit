// The empty Inbox (SPEC UI-63, NEXT-45; to-dos 433 and 500). With no step in it, Inbox holds the sweeper's
// ideas for a next step as its rows, and the card shows one as a step with Start and Not now; once the last idea is
// gone, the list still shows Inbox with its count 0 and one "Nothing waiting" row, picked while the card shows the
// empty Inbox. A step that arrives takes the ideas out of Inbox. Checks, at 1280 px dark and 390 px light:
// - Inbox counts the ideas and lists them as its rows in the agent's order; the first is picked and on the card;
// - picking another idea's row shows it on the card, picked;
// - R on an idea's row (desktop) keeps that idea on the card;
// - Not now takes the idea off and the agent's listing shows it put aside; the card goes on to an idea still listed;
// - Start takes the idea off and makes a to-do with its text, which the list shows;
// - with the last idea gone, Inbox shows count 0 and its "Nothing waiting" row is picked;
// - picking another item and then the "Nothing waiting" row brings the empty Inbox back, picked;
// - new ideas fill Inbox again, and a step that arrives takes their place there;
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
      const [tony, memo, stale] = ideas.map((idea) => idea.text);
      await call(AGENT, "PUT", "/api/ideas", { ideas });
      const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, colorScheme: view.scheme });
      await context.setExtraHTTPHeaders({ cookie: user.cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(30e3);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`, { timeout: 60e3 });
      await page.locator(".sidebar-list li.idea-row").first().waitFor({ state: "attached" });
      // The inactivity question can open on a copy of the live database and take every click.
      await sleep(3000);
      const idle = page.locator("dialog#idle[open]");
      if (await idle.count()) await idle.locator("button", { hasText: "Return" }).click();

      // On a phone the list sits behind the menu; its contents are in the DOM all the same.
      const inbox = () => page.evaluate(() => {
        const group = document.querySelector(".sidebar-group.queue");
        const rows = group ? [...group.querySelectorAll("li.side-item")] : [];
        const count = group && group.querySelector(".group-count");
        const card = document.querySelector("#next > .next-card:not(.motion-ghost)");
        const title = (row) => (row.classList.contains("inbox-empty") ? "empty" : row.querySelector(".sidebar-title").textContent.trim());
        return {
          count: count ? count.textContent.trim() : null,
          ideas: rows.filter((row) => row.classList.contains("idea-row")).map(title),
          steps: rows.filter((row) => row.dataset.step).length,
          picked: rows.filter((row) => row.classList.contains("sel")).map(title),
          current: rows.filter((row) => row.querySelector(".side-row")?.getAttribute("aria-current") === "true").length,
          empty: rows.some((row) => row.classList.contains("inbox-empty")),
          cardIdea: card && card.classList.contains("idea-step") ? card.querySelector(".ask-text").textContent.trim() : null,
          cardWhy: card && card.querySelector(".why") ? card.querySelector(".why").textContent.trim() : null,
          otherPicked: document.querySelectorAll(".sidebar-list li.sel:not(.idea-row, .inbox-empty)").length,
        };
      });
      const cardKey = (name) => page.locator("#next > .idea-step .answers").getByRole("button", { name });
      // A phone shows the list as its own screen; picking a row there goes back to the card.
      const pickRow = async (row) => {
        if (view.width < 600) await page.locator(".phone-back").click().catch(() => {});
        await sleep(400);
        await row.click();
        await sleep(600);
      };

      let seen = await inbox();
      check(`${view.name}: Inbox counts the ideas and lists them in the agent's order`,
        seen.count === "3" && JSON.stringify(seen.ideas) === JSON.stringify([tony, memo, stale]) && !seen.empty && seen.steps === 0, JSON.stringify(seen));
      check(`${view.name}: the first idea is picked and on the card with why now`,
        JSON.stringify(seen.picked) === JSON.stringify([tony]) && seen.current === 1 && seen.cardIdea === tony && seen.cardWhy === IDEAS[0].why && seen.otherPicked === 0, JSON.stringify(seen));
      await page.screenshot({ path: path.join(work, `ideas-inbox-${view.name}.png`), fullPage: false });

      await pickRow(page.locator(".sidebar-list li.idea-row > .side-row", { hasText: memo }));
      seen = await inbox();
      check(`${view.name}: picking another idea's row shows it on the card, picked`,
        JSON.stringify(seen.picked) === JSON.stringify([memo]) && seen.cardIdea === memo, JSON.stringify(seen));
      await page.screenshot({ path: path.join(work, `ideas-inbox-${view.name}-picked.png`), fullPage: false });
      if (view.width >= 600) {
        // R (reply) on an idea's row has nothing to reply to: the card stays on that idea.
        await page.locator("#next").click({ position: { x: 5, y: 5 } }).catch(() => {});
        for (let tries = 0; tries < 6; tries += 1) {
          const on = await page.evaluate(() => {
            const node = document.querySelector(".keyboard-current");
            return node?.dataset.idea ? node.textContent : null;
          });
          if (on && on.includes(memo)) break;
          await page.keyboard.press("j");
          await sleep(200);
        }
        await page.keyboard.press("r");
        await sleep(600);
        seen = await inbox();
        check(`${view.name}: R on an idea's row keeps that idea on the card`, seen.cardIdea === memo, JSON.stringify(seen));
      }

      state = await call(user, "GET", "/api/state");
      await cardKey("Not now").click();
      // The page takes the idea off at once; the server's answer may come later on a busy machine.
      let listing = await call(AGENT, "GET", "/api/ideas");
      for (let tries = 0; tries < 40 && listing.set_aside[0]?.text !== memo; tries += 1) {
        await sleep(500);
        listing = await call(AGENT, "GET", "/api/ideas");
      }
      seen = await inbox();
      check(`${view.name}: Not now takes the idea off and the sweeper sees it put aside`,
        !seen.ideas.includes(memo) && listing.set_aside[0].text === memo && listing.set_aside[0].how === "set aside",
        JSON.stringify({ seen, aside: listing.set_aside[0] }));
      check(`${view.name}: the card goes on to an idea still listed`,
        seen.count === "2" && seen.cardIdea === tony && JSON.stringify(seen.picked) === JSON.stringify([tony]), JSON.stringify(seen));

      const before = new Set(state.items.map((item) => item.id));
      await cardKey("Start").click();
      // The to-do comes with the server's answer, which may take a while on a busy machine.
      let todo = null;
      for (let tries = 0; tries < 40 && !todo; tries += 1) {
        await sleep(500);
        state = await call(user, "GET", "/api/state");
        todo = state.items.find((item) => !before.has(item.id) && item.title === tony && item.key.startsWith("todo-"));
      }
      if (todo) await page.locator(`.sidebar-list li[data-item="${todo.id}"]`).waitFor({ state: "attached", timeout: 30e3 }).catch(() => {});
      seen = await inbox();
      check(`${view.name}: Start takes the idea off and makes a to-do with its text`,
        !seen.ideas.includes(tony) && Boolean(todo) && seen.cardIdea === stale, JSON.stringify({ seen, todo: todo && todo.key }));
      const inList = todo && (await page.locator(`.sidebar-list li[data-item="${todo.id}"]`).count()) > 0;
      check(`${view.name}: the list shows the new to-do`, Boolean(inList), JSON.stringify(todo && todo.id));

      await cardKey("Not now").click();
      await sleep(800);
      seen = await inbox();
      check(`${view.name}: with the last idea gone, Inbox shows 0 and its "Nothing waiting" row is picked`,
        seen.count === "0" && seen.empty && JSON.stringify(seen.picked) === JSON.stringify(["empty"]) && seen.current === 1 && seen.cardIdea === null,
        JSON.stringify(seen));

      if (view.width >= 600 && todo) {
        // The new to-do's group (Busy) may be folded.
        await page.evaluate((id) => { const details = document.querySelector(`.sidebar-list li[data-item="${id}"]`).closest("details"); if (details) details.open = true; }, todo.id);
        await page.locator(`.sidebar-list li[data-item="${todo.id}"] > .side-row`).click();
        await sleep(500);
        seen = await inbox();
        check(`${view.name}: picking an item unpicks the "Nothing waiting" row`, seen.empty && seen.picked.length === 0 && seen.current === 0, JSON.stringify(seen));
        await page.locator(".sidebar-list li.inbox-empty > .side-row").click();
        await sleep(500);
        seen = await inbox();
        check(`${view.name}: the "Nothing waiting" row brings the empty Inbox back, picked`,
          JSON.stringify(seen.picked) === JSON.stringify(["empty"]) && seen.current === 1, JSON.stringify(seen));
      }

      // New ideas fill Inbox again; a step that arrives takes their place there.
      const fresh = IDEAS.map((idea) => ({ ...idea, text: `${idea.text} again (${view.name})` }));
      await call(AGENT, "PUT", "/api/ideas", { ideas: fresh });
      await page.waitForFunction(() => document.querySelectorAll(".sidebar-list li.idea-row").length === 3, null, { timeout: 30e3 }).catch(() => {});
      seen = await inbox();
      check(`${view.name}: new ideas fill Inbox again`, seen.ideas.length === 3 && seen.count === "3", JSON.stringify(seen));
      const key = `note:ideas-test-${view.name}`;
      await call(AGENT, "PUT", "/api/items", { key, title: "Ideas test step", stage: "building" });
      await call(AGENT, "POST", "/api/steps", { item_key: key, need: "decide:test", ask: "Pick a threshold", score: 99, size: "small", progress: 0 });
      await page.waitForFunction(() => document.querySelectorAll(".sidebar-list li.idea-row").length === 0, null, { timeout: 30e3 }).catch(() => {});
      seen = await inbox();
      check(`${view.name}: a step that arrives takes the ideas' place in Inbox`,
        seen.ideas.length === 0 && seen.steps === 1 && seen.count === "1" && seen.cardIdea === null, JSON.stringify(seen));
      // Leave the next view an empty Inbox.
      state = await call(user, "GET", "/api/state");
      for (const step of [...state.queue, ...state.ready_next]) await call(user, "POST", `/api/steps/${step.id}/dismiss`, {});
      await call(AGENT, "PUT", "/api/ideas", { ideas: [] });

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
