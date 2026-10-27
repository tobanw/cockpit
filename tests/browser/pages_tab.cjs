// The Pages tab lists every page sessions shared on an item, open or closed, and shows the chosen one beside
// the list (SPEC API-4, to-do 209 of 19 Oct). Checks, on a copy of the live database:
// - at 1280 px the list holds one row per page, the last changed is chosen and drawn beside the list, a click on
//   another row draws that one and names it in the address, and the box finds pages by page or item title;
// - at 390 px the preview is hidden and a row is a link to the page itself;
// - every Cockpit page's header leads to the tab;
// - no page error or blocked resource on the way.
// Saves a screenshot per width, in light and dark, to the work folder it prints.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/pages_tab.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-pages-"));
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const listed = (await (await fetch(`${info.origin}/api/pages`, { headers: { cookie: `${info.name}=${info.value}` } })).json()).pages;
    check("the copy holds at least two pages", listed.length >= 2, `${listed.length} pages`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const problems = [];
    const open = async (width, height, scheme) => {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.on("pageerror", (error) => problems.push(`${width} px: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`${width} px, ${page.url()}: ${message.text()} ${message.location().url || ""}`);
      });
      return page;
    };

    // Desktop.
    const wide = await open(1280, 860, "light");
    await wide.goto(`${info.origin}/pages`);
    await wide.waitForSelector(".pages-row");
    check("one row per page", (await wide.locator(".pages-row").count()) === listed.length,
      `${await wide.locator(".pages-row").count()} rows for ${listed.length} pages`);
    const first = await wide.locator(".pages-row").first().getAttribute("data-page");
    check("the last changed page leads the list", Number(first) === listed[0].id, `row ${first}, newest ${listed[0].id}`);
    check("the leading row is chosen", (await wide.locator(".pages-row[aria-current]").getAttribute("data-page")) === first, "");
    const frameSrc = await wide.locator(".pages-frame").getAttribute("src");
    check("the chosen page is drawn beside the list", frameSrc.startsWith(`/pages/${first}/figure`), frameSrc);
    const frame = wide.frameLocator(".pages-frame");
    await frame.locator("body").waitFor();
    check("the drawn page has content", (await frame.locator("body").innerText()).trim().length > 0, "empty body");
    await wide.screenshot({ path: path.join(work, "pages-1280-light.png") });

    const second = wide.locator(".pages-row").nth(1);
    const secondId = await second.getAttribute("data-page");
    await second.click();
    check("a click draws that page", (await wide.locator(".pages-frame").getAttribute("src")).startsWith(`/pages/${secondId}/figure`), "");
    check("the address names it", new URL(wide.url()).search === `?id=${secondId}`, wide.url());
    check("the preview names its item", (await wide.locator(".pages-preview-head .note").innerText()).includes(listed[1].item_title), "");
    // All work opens only items still on it, so an item it no longer shows has no link.
    const itemLinks = await wide.locator(".pages-preview-head .note a").count();
    check("the item links to All work only while All work shows it", !listed[1].item_on_board ? itemLinks === 0
      : (await wide.locator(".pages-preview-head .note a").getAttribute("href")) === `/#home/item/${listed[1].item_id}`, "");

    await wide.goBack();
    check("Back draws the page shown before", (await wide.locator(".pages-frame").getAttribute("src")).startsWith(`/pages/${first}/figure`), "");

    // A poll that finds a new page keeps the frame being read, and the keyboard on its row.
    await wide.evaluate(() => { document.querySelector(".pages-frame").kept = true; });
    await wide.locator(".pages-row").nth(2).focus();
    const focusedId = await wide.locator(".pages-row").nth(2).getAttribute("data-page");
    const agent = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "pages-test", "content-type": "application/json" };
    // On an item of its own: an item in the copy may already hold the most pages it can.
    const own = await (await fetch(`${info.origin}/api/items`, {
      method: "PUT", headers: agent, body: JSON.stringify({ key: `note:pages-test-${Date.now()}`, title: "Pages test" }),
    })).json();
    const added = await (await fetch(`${info.origin}/api/items/${own.id}/pages`, {
      method: "POST", headers: agent, body: JSON.stringify({ title: "Pages test addition", html: "<p>new</p>" }),
    })).json();
    await wide.evaluate(() => refresh());
    await wide.waitForSelector(`.pages-row[data-page="${added.id}"]`);
    check("a poll keeps the frame being read", await wide.evaluate(() => document.querySelector(".pages-frame").kept === true), "the frame was redrawn");
    check("a poll keeps the keyboard on its row", await wide.evaluate(() => document.activeElement?.dataset.page) === focusedId, "focus moved");
    listed.unshift({ ...added, item_title: listed[0].item_title });

    // J picks a row and Enter shows it, staying on Pages.
    await wide.locator("body").click({ position: { x: 5, y: 600 } });
    await wide.keyboard.press("j");
    const picked = await wide.locator(".pages-row.keyboard-current").getAttribute("data-page");
    await wide.keyboard.press("Enter");
    check("J then Enter shows the picked page", new URL(wide.url()).pathname === "/pages"
      && (await wide.locator(".pages-frame").getAttribute("src")).startsWith(`/pages/${picked}/figure`), wide.url());

    const word = listed[1].title.split(/\s+/)[0];
    await wide.fill("#pages-find", word);
    const found = listed.filter((entry) => `${entry.title} ${entry.item_title}`.toLowerCase().includes(word.toLowerCase())).length;
    check(`the box finds pages by "${word}"`, (await wide.locator(".pages-row").count()) === found, `${await wide.locator(".pages-row").count()} rows, ${found} expected`);
    await wide.fill("#pages-find", "zzqqxx no such page");
    check("a search with no match says so", (await wide.locator(".pages-empty").innerText()).includes("zzqqxx"), "");
    await wide.fill("#pages-find", "");

    const dark = await open(1280, 860, "dark");
    await dark.goto(`${info.origin}/pages`);
    await dark.waitForSelector(".pages-frame");
    await sleep(500);
    await dark.screenshot({ path: path.join(work, "pages-1280-dark.png") });

    // Phone.
    const phone = await open(390, 844, "light");
    await phone.goto(`${info.origin}/pages`);
    await phone.waitForSelector(".pages-row");
    check("the phone hides the preview", !(await phone.locator(".pages-preview").isVisible()), "preview visible");
    const href = await phone.locator(".pages-row").first().getAttribute("href");
    check("a row on the phone links to the page", href === listed[0].url, href);
    const scroll = await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check("the phone page does not scroll sideways", scroll <= 0, `${scroll} px too wide`);
    await phone.screenshot({ path: path.join(work, "pages-390-light.png"), fullPage: false });
    const phoneDark = await open(390, 844, "dark");
    await phoneDark.goto(`${info.origin}/pages`);
    await phoneDark.waitForSelector(".pages-row");
    await phoneDark.screenshot({ path: path.join(work, "pages-390-dark.png") });

    // Every page's header leads here: a tab on a wide screen, the brand menu on a phone.
    for (const at of ["/", "/briefing", "/usage", "/spec", "/skills"]) {
      const tab = await open(1440, 900, "light");
      await tab.goto(`${info.origin}${at}`);
      check(`${at} has the Pages tab`, (await tab.locator('.page-tabs a[href="/pages"]').count()) === 1, "");
      check(`${at} has Pages in the brand menu`, (await tab.locator('.brand-menu a.phone-only[href="/pages"]').count()) === 1, "");
    }

    // The harness has no skills checkout, so the Skills page's own load fails there whatever this tab does.
    const ours = problems.filter((problem) => !problem.includes("/skills:"));
    check("no page error or blocked resource", ours.length === 0, ours.join(" | "));
    console.error(`  screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  if (results.some((result) => !result.ok)) process.exitCode = 1;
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
