// Your latest message (step 718, 27 Oct): the Messages panel is gone, and the work list sorted by Your latest
// message shows the user's messages under the work they went to. Checks, at desktop and phone width:
// - the page has no Messages panel;
// - Sort offers Your latest message, and in it the Group picker leaves out Who moves next;
// - every message of the user's from the last day in the state shows once on the page, under a row of the list;
// - the rows are in the order of their latest message, newest first;
// - a row shows at most three messages until its "N more", which shows the rest, and older failed or waiting ones;
// - the open work the user sent nothing to follows, so opening it still finds its row;
// - the Messages entry of the keyboard menu (#board/messages) sorts the list this way;
// - no page errors.
// Saves a screenshot of the list per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/messages_view.cjs
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DAY_MS = 24 * 3600e3;

async function main() {
  const work = workFolder("cockpit-messages-view-");
  const checkout = path.join(__dirname, "..", "..");
  const server = spawn(path.join(checkout, ".venv", "bin", "python"), [path.join(__dirname, "serve_preview.py"), work],
    { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, PYTHONPATH: path.join(checkout, "src") } });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = `${info.name}=${info.value}`;
    const state = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((response) => response.json());
    const since = new Date(Date.now() - DAY_MS).toISOString().slice(0, 19);
    const mine = state.messages.filter((message) => message.author === "user" && message.created_at >= since).map((message) => message.id);
    if (mine.length < 5) throw new Error(`the copied database has ${mine.length} messages of the user's from the last day; the check needs 5`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: width > 400 ? "light" : "dark" });
      await context.setExtraHTTPHeaders({ cookie });
      await context.addInitScript(() => localStorage.setItem("cockpit:work-sort", JSON.stringify("messages")));
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/classic`);
      await page.locator("#work .row-msgs").first().waitFor();

      const seen = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#work .row")].filter((row) => row.querySelector(":scope > .row-msgs"));
        const times = rows.map((row) => row.querySelector(".row-msgs .msg .row-age").dataset.time);
        const sort = document.querySelector('#work select[data-key="work:sort"]');
        const group = document.querySelector('#work select[data-key="work:group"]');
        return {
          panel: Boolean(document.getElementById("messages")),
          sort: sort.value,
          groups: [...group.options].map((option) => option.value),
          times,
          counts: rows.map((row) => row.querySelectorAll(":scope > .row-msgs .msg:not(.failed):not(.waiting)").length),
          quiet: [...document.querySelectorAll("#work .row")].filter((row) => !row.querySelector(":scope > .row-msgs")).length,
          more: rows.findIndex((row) => row.querySelector(":scope > .row-msgs > .link-button")),
        };
      });
      check(`${width}px: no Messages panel`, !seen.panel, "the #messages panel is on the page");
      check(`${width}px: Sort reads Your latest message`, seen.sort === "messages", seen.sort);
      check(`${width}px: no Who moves next grouping in this view`, !seen.groups.includes("next"), seen.groups.join(", "));
      check(`${width}px: rows by latest message, newest first`,
        seen.times.every((time, at) => at === 0 || seen.times[at - 1] >= time), seen.times.join(" "));
      check(`${width}px: at most three messages per row, besides failed or waiting ones`, seen.counts.every((count) => count <= 3), seen.counts.join(","));
      check(`${width}px: the open work without messages follows`, seen.quiet > 0, "no rows without messages");
      if (seen.more >= 0) {
        const row = page.locator("#work .row").filter({ has: page.locator(":scope > .row-msgs > .link-button") }).first();
        const words = await row.locator(":scope > .row-msgs > .link-button").textContent();
        const before = await row.locator(":scope > .row-msgs .msg").count();
        await row.locator(":scope > .row-msgs > .link-button").click();
        const after = await row.locator(":scope > .row-msgs .msg").count();
        check(`${width}px: "${words}" shows the rest`, after === before + Number(words.split(" ")[0]), `${after} after ${words}`);
      }
      // Every message of the user's from the last day shows once.
      for (const button of await page.locator("#work .row-msgs > .link-button").all()) {
        if ((await button.textContent()).endsWith("more")) await button.click();
      }
      const shownIds = await page.evaluate(() => [...document.querySelectorAll("#work .msg[data-message]")].map((el) => Number(el.dataset.message)));
      const missing = mine.filter((id) => !shownIds.includes(id));
      const twice = shownIds.filter((id, at) => shownIds.indexOf(id) !== at);
      check(`${width}px: each of the user's ${mine.length} messages of the last day shows once`, !missing.length && !twice.length,
        `missing ${missing.join(",")}; twice ${twice.join(",")}`);
      await page.locator("#work").screenshot({ path: path.join(work, `messages-${width}.png`), animations: "disabled", timeout: 20000 });
      check(`${width}px: no page errors`, !errors.length, errors.join("; "));
      await context.close();
    }

    // The keyboard menu's Messages entry sorts the list.
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie });
    await context.addInitScript(() => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("cockpit:work-sort", JSON.stringify("recent")); sessionStorage.setItem("seeded", "1"); } });
    const page = await context.newPage();
    await page.goto(`${info.origin}/classic#board/messages`);
    await page.locator("#work .row-msgs").first().waitFor();
    check("#board/messages sorts the list by Your latest message",
      await page.locator('#work select[data-key="work:sort"]').inputValue() === "messages", "not sorted");
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  console.error(`screenshots in ${work}`);
  if (results.some((result) => !result.ok)) process.exitCode = 1;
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
