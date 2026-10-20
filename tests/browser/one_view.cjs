// One view (SPEC VIEW-18; feedback 263, 266) with Matters most (SPEC VIEW-17; feedback 227, 262). Puts a list
// of three items that wait on someone other than the user and hands one step to an agent, then checks, at
// desktop and phone width:
// - the queue holds only the user's own groups: no Agents on it and no In progress there;
// - All work says what it holds, and so does each of its groups, in a line under its heading;
// - Matters most is All work's first group, with each item's title and the sweep's line, in the order put; a
//   long line wraps instead of being cut off;
// - the handed step shows under You handed these at the top of With agents, and its arrow key opens its item's row;
// - every item shows once in All work, a handed step's item too;
// - every group's heading count, in the queue and in All work, matches the rows it shows when open (with
//   Closed's "Show N more");
// - All work shows on Cockpit and not on Board, and Board shows Sessions;
// - opening an item from elsewhere (a status light, the Pinned list) opens its row under Matters most;
// - an old item link (#board/item/N) opens the item on Cockpit too;
// - an empty list hides Matters most, and its items go back to their groups.
// Saves a screenshot of All work per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/one_view.cjs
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

const LINES = [
  "IG-11 reviews the scorer fix",
  "Goes to prod with Tuesday's release, then comes back to you to check the numbers there",
  "Cody decides the rollout date on Monday",
];
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "one-view", "content-type": "application/json" };

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-one-view-"));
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
    const state = await call(headers, "GET", "/api/state");
    const picked = state.items.filter((item) => !item.archived && item.stage !== "done" && item.ball !== "you").slice(0, 3);
    if (picked.length < 3) throw new Error(`the copied database has ${picked.length} items in progress; the check needs 3`);
    const put = (entries) => fetch(`${info.origin}/api/in-progress`, { method: "PUT", headers, body: JSON.stringify({ entries }) });
    const stored = await put(picked.map((item, index) => ({ item_id: item.id, line: LINES[index] })));
    check("the list is stored", stored.ok, `HTTP ${stored.status}: ${await stored.text()}`);
    // A step the user hands to an agent.
    const handedKey = `note:one-view-${Date.now()}`;
    const handedItem = await call(AGENT, "PUT", "/api/items", { key: handedKey, title: "One view: handed", stage: "building", sessions: [SESSION_B] });
    const handedStep = (await call(AGENT, "POST", "/api/steps", { item_key: handedKey, need: "decide", ask: "One view: hand this over?", session_id: SESSION_B })).step;
    await call(headers, "POST", `/api/steps/${handedStep.id}/hand-off`, { text: "Go ahead" });

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark" });
      await context.setExtraHTTPHeaders({ cookie: headers.cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const group = page.locator("#work details.group.in-progress");
      await group.locator(".row").first().waitFor();

      const seen = await page.evaluate((handedItemId) => {
        const group = document.querySelector("#work details.group.in-progress");
        const groups = [...document.querySelectorAll("#work details.group")];
        const handed = document.querySelector("#work details.group.agents .with-agents");
        const rows = [...document.querySelectorAll("#work .row[data-item]")].map((row) => Number(row.dataset.item));
        return {
          queueGroups: [...document.querySelectorAll("#queue details.group")].map((each) => each.className),
          caption: document.querySelector("#work > .group-caption")?.textContent || "",
          uncaptioned: groups.filter((each) => !each.querySelector(":scope > .group-caption")?.textContent).map((each) => each.className),
          first: groups[0] === group,
          head: [group.querySelector(".group-name").firstChild.textContent, group.querySelector(".group-count").textContent].join(" "),
          entries: [...group.querySelectorAll(":scope > .list > .row")].map((row) => ({
            id: Number(row.dataset.item), title: row.querySelector(".row-title").textContent, line: row.querySelector(".row-sub").textContent,
          })),
          handedShown: Boolean(handed && handed.querySelector(`li[data-step]`) && handed.querySelector(".handed-head").textContent.startsWith("You handed these")),
          handedRow: rows.includes(handedItemId),
          twice: rows.filter((id, at) => rows.indexOf(id) !== at),
        };
      }, handedItem.id);
      check(`${width} px: the queue holds only the user's groups`,
        seen.queueGroups.every((cls) => !/with-agents|in-progress/.test(cls)), JSON.stringify(seen.queueGroups));
      check(`${width} px: All work says what it holds`, /each piece once/.test(seen.caption), seen.caption);
      check(`${width} px: every All work group says what it holds`, seen.uncaptioned.length === 0, JSON.stringify(seen.uncaptioned));
      check(`${width} px: Matters most is All work's first group`, seen.first, "another group first");
      check(`${width} px: it is headed Matters most 3`, seen.head === "Matters most 3", seen.head);
      const expected = picked.map((item, index) => ({ id: item.id, title: item.title, line: LINES[index] }));
      check(`${width} px: titles and lines show in the order put`, JSON.stringify(seen.entries) === JSON.stringify(expected),
        JSON.stringify(seen.entries));
      check(`${width} px: the handed step shows under You handed these in With agents`, seen.handedShown, "not there");
      check(`${width} px: the handed step's item has its own row`, seen.handedRow, "no row for it");
      check(`${width} px: every item shows once in All work`, seen.twice.length === 0, JSON.stringify(seen.twice));
      const long = group.locator(".row").nth(1).locator(".row-sub");
      const wraps = await long.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 }));
      check(`${width} px: a long line is not cut off`, !wraps.cut, JSON.stringify(wraps));

      // Every group opened: its heading count is the rows under it (feedback 262: "says 7 ... and then nothing").
      const counts = await page.evaluate(async () => {
        const groups = [...document.querySelectorAll("#queue details.group, #work details.group")];
        for (const each of groups) each.open = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return groups.map((each) => {
          const rows = each.querySelectorAll(":scope > .list > [data-step], :scope > .list > [data-item], :scope > ul > li:not(.more-row), :scope > .with-agents > ul > li");
          // Closed lists its newest and names the rest on its "Show N more" button.
          const more = Number((each.querySelector(":scope > ul > li.more-row")?.textContent.match(/Show (\d+) more/) || [0, 0])[1]);
          const shown = [...rows].filter((row) => row.getBoundingClientRect().height > 0).length + more;
          return { group: each.className, count: Number(each.querySelector(".group-count").textContent), shown };
        });
      });
      const off = counts.filter((entry) => entry.count !== entry.shown);
      check(`${width} px: each of ${counts.length} groups shows as many rows as its count`, counts.length >= 3 && off.length === 0, JSON.stringify(off));
      await page.reload();
      await group.locator(".row").first().waitFor();

      const views = await page.evaluate(() => ({ work: getComputedStyle(document.getElementById("work")).display }));
      check(`${width} px: All work shows on Cockpit`, views.work !== "none", JSON.stringify(views));
      const shot = path.join(work, `work-${width}.png`);
      await page.locator("#work").screenshot({ path: shot });
      console.error(`  screenshot ${shot}`);

      // The handed step's arrow key opens its item.
      await page.evaluate(() => { const g = document.querySelector("#work details.group.agents"); if (g) g.open = true; });
      await page.locator(`#work .with-agents li[data-step="${handedStep.id}"] .handed-open`).click();
      const handedOpen = await waitFor(() => page.evaluate((id) => !!document.querySelector(`#work .row.open[data-item="${id}"]`), handedItem.id), (now) => now);
      check(`${width} px: the handed step's arrow key opens its item`, handedOpen, "not opened");

      // A status light or the Pinned list opens the item through openInWork with the item's own group.
      await page.evaluate(() => { document.querySelector("#work details.group.in-progress").open = false; });
      await page.evaluate(([id, ball]) => window.openInWork(id, ball), [picked[0].id, picked[0].ball]);
      const opened = await waitFor(() => page.evaluate((id) => ({
        view: document.documentElement.dataset.view,
        open: !!document.querySelector(`#work details.group.in-progress[open] .row.open[data-item="${id}"]`),
      }), picked[0].id), (now) => now.open);
      check(`${width} px: opening an item from elsewhere opens its row under Matters most`, opened.open && opened.view === "cockpit", JSON.stringify(opened));

      await page.locator(".page-tabs a[data-view='board']").click();
      const board = await page.evaluate(() => ({
        view: document.documentElement.dataset.view,
        work: getComputedStyle(document.getElementById("work")).display,
        sessions: getComputedStyle(document.getElementById("sessions")).display,
      }));
      check(`${width} px: Board shows Sessions and not All work`, board.view === "board" && board.work === "none" && board.sessions !== "none",
        JSON.stringify(board));

      await page.goto(`${info.origin}/#board/item/${picked[2].id}`);
      const linked = await waitFor(() => page.evaluate((id) => ({
        view: document.documentElement.dataset.view,
        open: !!document.querySelector(`#work .row.open[data-item="${id}"]`),
      }), picked[2].id), (now) => now.open);
      check(`${width} px: an old #board/item link opens the item on Cockpit`, linked.open && linked.view === "cockpit", JSON.stringify(linked));
      check(`${width} px: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }

    const cleared = await put([]);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: headers.cookie });
    const page = await context.newPage();
    await page.goto(`${info.origin}/`);
    await page.locator("#work details.group").first().waitFor();
    await sleep(500);
    const after = await page.evaluate((ids) => ({
      groups: document.querySelectorAll("#work details.group.in-progress").length,
      back: ids.every((id) => document.querySelector(`#work .row[data-item="${id}"]`)),
    }), picked.map((item) => item.id));
    check("an empty list hides Matters most, and its items go back to their groups", cleared.ok && after.groups === 0 && after.back, JSON.stringify(after));
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

// The value `read` gives once `ok` holds it, or its last value after 5 s.
async function waitFor(read, ok) {
  const end = Date.now() + 5000;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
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
