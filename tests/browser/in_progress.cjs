// In progress in the queue, next to Agents on it (SPEC VIEW-17; feedback 227, 262), and All work on the main
// view (SPEC VIEW-18; feedback 263). Puts a list of three items that wait on someone other than the user,
// then checks, at desktop and phone width:
// - In progress is a group in the queue, after Agents on it when that shows, with each item's title and the
//   sweep's line, in the order put; a long line wraps instead of being cut off;
// - every group's heading count, in the queue and in All work, matches the rows it shows when open (with
//   Closed's "Show N more");
// - All work shows on Cockpit and not on Board, and Board shows Sessions;
// - pressing an entry opens that item in All work, on Cockpit;
// - an old item link (#board/item/N) opens the item on Cockpit too;
// - an empty list hides the group.
// Saves a screenshot of the queue per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/in_progress.cjs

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

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-in-progress-"));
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
    const state = await fetch(`${info.origin}/api/state`, { headers }).then((response) => response.json());
    const picked = state.items.filter((item) => !item.archived && item.stage !== "done" && item.ball !== "you").slice(0, 3);
    if (picked.length < 3) throw new Error(`the copied database has ${picked.length} items in progress; the check needs 3`);
    const put = (entries) => fetch(`${info.origin}/api/in-progress`, { method: "PUT", headers, body: JSON.stringify({ entries }) });
    const stored = await put(picked.map((item, index) => ({ item_id: item.id, line: LINES[index] })));
    check("the list is stored", stored.ok, `HTTP ${stored.status}: ${await stored.text()}`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark" });
      await context.setExtraHTTPHeaders({ cookie: headers.cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      const group = page.locator("#queue details.group.in-progress");
      await group.locator("li").first().waitFor();

      const seen = await page.evaluate(() => {
        const group = document.querySelector("#queue details.group.in-progress");
        const handed = document.querySelector("#queue details.group.with-agents");
        return {
          side: Boolean(document.querySelector(".side #in-progress, .side .progress-list")),
          afterAgents: !handed || handed.nextElementSibling === group,
          head: [group.querySelector(".group-name").firstChild.textContent, group.querySelector(".group-count").textContent].join(" "),
          entries: [...group.querySelectorAll("li")].map((li) => ({
            id: Number(li.dataset.progress), title: li.querySelector(".progress-title").textContent, line: li.querySelector(".progress-line").textContent,
          })),
        };
      });
      check(`${width} px: In progress is in the queue, not the side`, !seen.side, "a list in the side");
      check(`${width} px: it comes right after Agents on it`, seen.afterAgents, "another group between them");
      check(`${width} px: it is headed In progress 3`, seen.head === "In progress 3", seen.head);
      const expected = picked.map((item, index) => ({ id: item.id, title: item.title, line: LINES[index] }));
      check(`${width} px: titles and lines show in the order put`, JSON.stringify(seen.entries) === JSON.stringify(expected),
        JSON.stringify(seen.entries));
      const long = group.locator("li").nth(1).locator(".progress-line");
      const wraps = await long.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth + 1, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }));
      check(`${width} px: a long line is not cut off`, !wraps.cut, JSON.stringify(wraps));

      // Every group opened: its heading count is the rows under it (feedback 262: "says 7 ... and then nothing").
      const counts = await page.evaluate(async () => {
        const groups = [...document.querySelectorAll("#queue details.group, #work details.group")];
        for (const each of groups) each.open = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return groups.map((each) => {
          const rows = each.querySelectorAll(":scope > .list > [data-step], :scope > .list > [data-item], :scope > ul > li:not(.more-row)");
          // Closed lists its newest and names the rest on its "Show N more" button.
          const more = Number((each.querySelector(":scope > ul > li.more-row")?.textContent.match(/Show (\d+) more/) || [0, 0])[1]);
          const shown = [...rows].filter((row) => row.getBoundingClientRect().height > 0).length + more;
          return { group: each.className, count: Number(each.querySelector(".group-count").textContent), shown };
        });
      });
      const off = counts.filter((entry) => entry.count !== entry.shown);
      check(`${width} px: each of ${counts.length} groups shows as many rows as its count`, counts.length >= 3 && off.length === 0, JSON.stringify(off));
      await page.reload();
      await group.locator("li").first().waitFor();

      const views = await page.evaluate(() => ({ work: getComputedStyle(document.getElementById("work")).display }));
      check(`${width} px: All work shows on Cockpit`, views.work !== "none", JSON.stringify(views));
      const shot = path.join(work, `queue-${width}.png`);
      await page.locator("#queue").screenshot({ path: shot });
      console.error(`  screenshot ${shot}`);

      await group.locator("li").first().locator("button").click();
      const opened = await waitFor(() => page.evaluate((id) => ({
        view: document.documentElement.dataset.view,
        open: !!document.querySelector(`#work .row.open[data-item="${id}"]`),
      }), picked[0].id), (now) => now.open);
      check(`${width} px: pressing an entry opens its item in All work on Cockpit`, opened.open && opened.view === "cockpit", JSON.stringify(opened));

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
    const hidden = await page.locator("#queue details.group.in-progress").count();
    check("an empty list hides the group", cleared.ok && hidden === 0, `${hidden} groups`);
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
