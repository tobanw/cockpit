// The picked row in the list at the left of / is in reversed colours (SPEC UI-58, to-do 418): dark with light text on
// the light page, light with dark text on the dark one. Checks, at desktop width, in both schemes:
// - Next up, picked when the page opens, has the page's text colour as its ground and the page's colour as its words;
// - an item picked from the list has the same, and Next up and the other rows go back to a clear ground;
// - the picked row's age keeps at least 4.5:1 contrast on that ground, and its words at least 7:1;
// - a just-added row (Just added lights it up for four seconds) keeps the reversed colours when picked;
// - no page errors.
// Screenshots of the list in each scheme go to the work folder.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs) and
// drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/picked_row.cjs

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

const { chromium } = require(PLAYWRIGHT);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = workFolder("cockpit-picked-row-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const scheme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(30e3);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      await page.locator(".sidebar-list li[data-item] > .side-row").first().waitFor();
      await sleep(500);

      const colours = () => page.evaluate(() => {
        // Each colour as sRGB through a canvas, so oklch() values compare and give a contrast ratio.
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const rgb = (colour) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = "#000";
          ctx.fillStyle = colour;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
          return { r, g, b, a };
        };
        const lum = ({ r, g, b }) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        const ratio = (x, y) => { const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
        const root = getComputedStyle(document.documentElement);
        const pageBg = rgb(root.getPropertyValue("--bg").trim());
        const pageText = rgb(root.getPropertyValue("--text").trim());
        const same = (x, y) => Math.abs(x.r - y.r) + Math.abs(x.g - y.g) + Math.abs(x.b - y.b) <= 6;
        const of = (el) => {
          const style = getComputedStyle(el);
          const bg = rgb(style.backgroundColor);
          return { bg, text: rgb(style.color), clear: bg.a === 0 };
        };
        const top = of(document.querySelector(".sidebar-top"));
        const picked = document.querySelector(".sidebar-list li.sel:not(.warn-row) > .side-row");
        const pickedOf = picked && of(picked);
        const age = picked && picked.querySelector(".sidebar-age");
        const others = [...document.querySelectorAll(".sidebar-list li[data-item]:not(.sel) > .side-row")].map(of);
        return {
          topReversed: same(top.bg, pageText) && same(top.text, pageBg),
          topClear: top.clear,
          picked: Boolean(picked),
          pickedReversed: Boolean(pickedOf) && same(pickedOf.bg, pageText) && same(pickedOf.text, pageBg),
          textRatio: pickedOf ? ratio(pickedOf.bg, pickedOf.text) : 0,
          ageRatio: pickedOf && age ? ratio(pickedOf.bg, rgb(getComputedStyle(age).color)) : 0,
          othersClear: others.every((row) => row.clear),
        };
      });

      const start = await colours();
      check(`${scheme}: Next up, picked at the start, is in reversed colours`, start.topReversed, JSON.stringify(start));
      await page.locator(".sidebar").screenshot({ path: path.join(work, `picked-row-${scheme}-next-up.png`) });

      // The second item row, so the pick is a change from what the page opened on.
      const row = page.locator(".sidebar-list li[data-item] > .side-row").nth(1);
      await row.click();
      await sleep(500);
      const after = await colours();
      check(`${scheme}: the picked item's row is in reversed colours`, after.picked && after.pickedReversed, JSON.stringify(after));
      check(`${scheme}: Next up and the other rows go back to a clear ground`, after.topClear && after.othersClear, JSON.stringify(after));
      check(`${scheme}: the picked row's words reach 7:1 and its age 4.5:1`, after.textRatio >= 7 && after.ageRatio >= 4.5,
        `words ${after.textRatio.toFixed(2)}, age ${after.ageRatio.toFixed(2)}`);
      await page.locator(".sidebar").screenshot({ path: path.join(work, `picked-row-${scheme}-item.png`) });
      // A to-do just added lights up for four seconds; picked during that time, its row keeps the reversed colours.
      await page.evaluate(() => document.querySelector(".sidebar-list li.sel[data-item]").classList.add("arrived"));
      await sleep(100);
      const arrived = await colours();
      check(`${scheme}: a just-added row, picked, keeps the reversed colours`, arrived.pickedReversed && arrived.textRatio >= 7, JSON.stringify(arrived));
      check(`${scheme}: no page errors`, errors.length === 0, errors.join(" | "));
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
