// Just added: a to-do added with + shows at once in the list at the left, visibly.
// Checks, on the main page at 1280 px dark and 390 px light, from the press of Enter in the Add box on:
// - the new to-do shows lit in the list, in Just added, the list's first group, and in view;
// - it is never listed twice, also when a poll brings the server's item before the server answers the Add (held here
//   for 3 s);
// - the light is off 4 s after the Add, also with reduced motion, where it does not fade (390 px);
// - two Adds of the same text, the second's answer held while polls bring both, show as two rows (1280 px);
// - on a phone, with the page scrolled down to read a card, the page scrolls up to the new row and stays there;
// - a click on it shows it on the card.
// Watches every drawing of the list, so it holds when the devbox is slow. Saves screenshots in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database, fake sessions; README.md says what it
// needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/add_arrives.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const { chromium } = require(PLAYWRIGHT);
const ROOT = path.join(__dirname, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(work, server) {
  const file = path.join(work, "cookie.json"); const end = Date.now() + 90e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error("server exited");
    if (fs.existsSync(file)) { const info = JSON.parse(fs.readFileSync(file, "utf8"));
      if (await fetch(`${info.origin}/healthz`).then((r) => r.ok, () => false)) return info; }
    await sleep(200);
  }
  throw new Error("no server");
}
(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-add-arrives-"));
  const server = spawn(path.join(ROOT, ".venv/bin/python"), [path.join(ROOT, "tests/browser/serve_preview.py"), work], { stdio: ["ignore", "ignore", "inherit"] });
  let browser; const fails = [];
  const check = (n, ok, d) => { console.log(`${ok ? "pass" : "FAIL"} ${n}${ok ? "" : ": " + d}`); if (!ok) fails.push(n); };
  try {
    const info = await up(work, server);
    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, scheme] of [[1280, "dark"], [390, "light"]]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, reducedMotion: width === 390 ? "reduce" : "no-preference" });
      await ctx.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await ctx.newPage(); page.setDefaultTimeout(120000);
      const errors = []; page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${info.origin}/`);
      await page.locator("#sidebar .sidebar-groups").waitFor({ timeout: 120000 });
      const title = `Renew passport ${width}`;
      // At 1280 the server's answer to the Add is held while polls bring the new item; at 390 the reader is far down.
      if (width === 1280) {
        await page.route("**/api/items/add", async (route) => {
          const response = await route.fetch();
          await sleep(3000);
          await route.fulfill({ response });
        });
      } else {
        await page.evaluate(() => window.scrollTo(0, 1100));
      }
      await page.locator(".sidebar-add").click();
      await page.locator('#add-box textarea[data-key="add:new"]').fill(title);
      // Watch every drawing of the list from the press on.
      await page.evaluate((title) => {
        const seen = window.__seen = { lit: false, litReal: false, maxRows: 0, firstGroup: new Set(), inView: false, group: new Set() };
        // In view: below the top bar and above the screen's bottom edge, in the list's own scroll box too.
        const inView = window.__inView = (box) => {
          const list = document.querySelector("#sidebar").getBoundingClientRect();
          const top = Math.max(document.querySelector(".top").getBoundingClientRect().bottom, list.top);
          return box.top >= top - 1 && box.bottom <= Math.min(innerHeight, list.bottom) + 1;
        };
        const look = () => {
          const rows = [...document.querySelectorAll("#sidebar li.side-item")].filter((li) => li.textContent.includes(title));
          seen.maxRows = Math.max(seen.maxRows, rows.length);
          for (const li of rows) {
            seen.group.add(li.closest("details")?.className || "");
            if (li.classList.contains("arrived")) { seen.lit = true; if (/^\d+$/.test(li.dataset.item)) seen.litReal = true; }
            const box = li.getBoundingClientRect();
            if (inView(box)) seen.inView = true;
          }
          const first = document.querySelector("#sidebar .sidebar-group");
          if (rows.length) seen.firstGroup.add(first ? first.className : "");
        };
        new MutationObserver(look).observe(document.getElementById("sidebar"), { childList: true, subtree: true });
        addEventListener("scroll", look, { capture: true, passive: true });
      }, title);
      await page.keyboard.press("Enter");
      await page.locator("#sidebar li.side-item", { hasText: title }).first().waitFor();
      if (width === 1280) {
        for (let i = 0; i < 3; i++) { await page.evaluate(() => refresh()); await sleep(700); }
      }
      await page.screenshot({ path: path.join(work, `add-arrives-${width}.png`) });
      // Wait until the server's item is drawn, then a poll or two more.
      await page.waitForFunction((title) => [...document.querySelectorAll("#sidebar li.side-item")].some((li) => li.textContent.includes(title) && /^\d+$/.test(li.dataset.item)), title, { timeout: 120000 });
      await page.evaluate(() => refresh());
      await sleep(3000);
      const seen = await page.evaluate(() => ({ ...window.__seen, group: [...window.__seen.group], firstGroup: [...window.__seen.firstGroup], arrived: ui.arrived }));
      console.log("  seen", JSON.stringify(seen));
      check(`${width}: lit when it first shows`, seen.lit, "never lit");
      check(`${width}: never listed twice`, seen.maxRows === 1, seen.maxRows);
      check(`${width}: always under Just added`, seen.group.every((g) => /\badded\b/.test(g)), seen.group.join(","));
      check(`${width}: Just added is the first group`, seen.firstGroup.every((g) => /\badded\b/.test(g)), seen.firstGroup.join(","));
      check(`${width}: in view`, seen.inView, "never in view");
      const end = await page.locator("#sidebar li.side-item", { hasText: title }).first()
        .evaluate((li) => { const box = li.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, inView: window.__inView(box) }; });
      check(`${width}: still in view at the end`, end.inView, JSON.stringify(end));
      const lightOff = await page.waitForFunction(() => !document.querySelector("#sidebar li.arrived"), null, { timeout: 8000 }).then(() => true, () => false);
      check(`${width}: light off after 4 s`, lightOff, "a row still has the light");
      const row = page.locator("#sidebar li.side-item", { hasText: title });
      await row.locator(".side-row").click();
      // The card heads with the to-do's text until its session puts a step, which then heads it.
      await page.waitForFunction((title) => (document.querySelector("#next")?.textContent || "").includes(title), title, { timeout: 60000 }).catch(() => {});
      const card = await page.locator("#next").innerText().catch(() => "");
      check(`${width}: click opens it on the card`, card.includes(title), card);
      if (width === 1280) {
        // Two Adds of the same text: the first answers at once, the second's answer is held while polls bring both.
        const twin = "Book dentist 1280";
        let adds = 0;
        await page.unroute("**/api/items/add");
        await page.route("**/api/items/add", async (route) => {
          const response = await route.fetch();
          if (++adds === 2) await sleep(4000);
          await route.fulfill({ response });
        });
        await page.evaluate((twin) => {
          window.__twins = { fewer: 0 };
          new MutationObserver(() => {
            const rows = [...document.querySelectorAll("#sidebar li.side-item")].filter((li) => li.textContent.includes(twin));
            if (window.__twins.both && rows.length < 2) window.__twins.fewer++;
            if (rows.length === 2) window.__twins.both = true;
          }).observe(document.getElementById("sidebar"), { childList: true, subtree: true });
        }, twin);
        for (let i = 0; i < 2; i++) {
          await page.locator(".sidebar-add").click();
          await page.locator('#add-box textarea[data-key="add:new"]').fill(twin);
          await page.keyboard.press("Enter");
        }
        for (let i = 0; i < 4; i++) { await sleep(800); await page.evaluate(() => refresh()); }
        await page.waitForFunction((twin) => [...document.querySelectorAll("#sidebar li.side-item")]
          .filter((li) => li.textContent.includes(twin) && /^\d+$/.test(li.dataset.item)).length === 2, twin, { timeout: 90000 }).catch(() => {});
        await page.evaluate(() => refresh());
        await sleep(2000);
        const twins = await page.evaluate((twin) => ({ ...window.__twins,
          end: [...document.querySelectorAll("#sidebar li.side-item")].filter((li) => li.textContent.includes(twin)).map((li) => li.dataset.item) }), twin);
        check(`${width}: two same Adds, two rows throughout`, twins.both && twins.fewer === 0 && twins.end.length === 2 && twins.end.every((id) => /^\d+$/.test(id)), JSON.stringify(twins));
      }
      check(`${width}: no page errors`, errors.length === 0, errors.join(" | "));
      await ctx.close();
    }
    console.error(`screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
    await new Promise((done) => (server.exitCode !== null || server.signalCode !== null ? done() : server.once("exit", done)));
    // The copy of the live database takes 200 MB a run; the screenshots stay.
    for (const name of fs.readdirSync(work)) if (!name.endsWith(".png")) fs.rmSync(path.join(work, name), { recursive: true, force: true });
  }
  process.exitCode = fails.length ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
