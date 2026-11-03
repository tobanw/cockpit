// The brand (SPEC UI-28): the head-up display's marker glowing amber on dark glass. Checks, in both schemes at
// desktop width and on a phone:
// - the header key shows the marker (icons.js's brand mask) on the dark glass with its glow;
// - while a step waits for the user, the key lights in the accent and the marker takes the accent's text colour;
// - on the rail, pointing at the key turns it into the menu's three lines, without the glow behind them;
// - on a phone the list screen's key is the menu's three lines in amber on the dark glass, without the glow, and lights
//   in the accent while a step waits;
// - the tab icon is the HUD drawing;
// - the Cockpit tag (UI-43) shows the amber marker on the dark glass;
// - no page errors.
// Saves a close-up screenshot of the key in each state in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database) and drives a headless Chromium.
// Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/brand_logo.cjs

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

async function main() {
  const work = workFolder("cockpit-brand-");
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
    const cookie = `${info.name}=${info.value}`;
    const icon = await fetch(`${info.origin}/static/icon.svg`).then((response) => response.text());
    check("the tab icon is the HUD drawing", icon.includes("#ffc46b") && icon.includes("<circle"), icon.slice(0, 120));
    const glow = await fetch(`${info.origin}/static/brand-glow.svg`).then((response) => response.status);
    check("the glow drawing is served", glow === 200, `HTTP ${glow}`);

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [390, "dark"], [390, "light"]]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: scheme, deviceScaleFactor: 3 });
      await context.setExtraHTTPHeaders({ cookie });
      context.setDefaultTimeout(180e3);
      // On a phone the rail, with the key, shows on the list screen (sidebar.js).
      if (width <= 640) await context.addInitScript(() => { try { sessionStorage.setItem("cockpit.phone.screen", "list"); } catch { /* none */ } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      // The load event waits for every stylesheet, look.css last, so the first read sees the finished look.
      await page.goto(info.origin + "/", { waitUntil: "load" });
      const tag = `${width}-${scheme}`;
      const key = page.locator(".brand-mark:visible").first();
      await key.waitFor();
      await sleep(400);
      // The key's colours ease between states; each read waits for the key's transitions, its marker's too, to end.
      const look = () => key.evaluate(async (element) => {
        await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => null)));
        const tile = getComputedStyle(element);
        const glyph = getComputedStyle(element, "::after");
        return { image: tile.backgroundImage, color: tile.backgroundColor, glyph: glyph.backgroundColor, mask: glyph.maskImage || glyph.webkitMaskImage };
      });
      const shoot = async (name) => {
        const box = await key.boundingBox();
        await page.screenshot({ path: path.join(work, `brand-${tag}-${name}.png`), clip: { x: Math.max(0, box.x - 10), y: Math.max(0, box.y - 10), width: 200, height: box.height + 20 } });
      };
      // app.js sets or clears data-waiting with each poll; hold the state the check reads.
      const hold = (waiting) => page.evaluate((on) => {
        window.__brandWaiting = on;
        const apply = () => { if (document.body.hasAttribute("data-waiting") !== window.__brandWaiting) document.body.toggleAttribute("data-waiting", window.__brandWaiting); };
        if (!window.__brandHeld) {
          window.__brandHeld = true;
          new MutationObserver(apply).observe(document.body, { attributes: true, attributeFilter: ["data-waiting"] });
        }
        apply();
      }, waiting);
      await hold(false);
      await sleep(250);
      const quiet = await look();
      if (width > 640) {
        check(`${tag}: the key is dark glass with the glow`, quiet.image.includes("radial-gradient") && quiet.image.includes("brand-glow.svg"), quiet.image);
      } else {
        check(`${tag}: the phone key is the menu on dark glass without the glow`, quiet.image.includes("radial-gradient") && !quiet.image.includes("brand-glow") && quiet.mask.includes("svg"), JSON.stringify(quiet));
      }
      check(`${tag}: the marker is amber`, quiet.glyph === "rgb(255, 196, 107)", quiet.glyph);
      await shoot("quiet");
      await hold(true);
      await sleep(250);
      const lit = await look();
      const accent = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.cssText = "background: var(--accent); color: var(--on-accent)";
        document.body.append(probe);
        const style = getComputedStyle(probe);
        const colours = { background: style.backgroundColor, text: style.color };
        probe.remove();
        return colours;
      });
      check(`${tag}: a waiting step lights the key in the accent`, lit.image === "none" && lit.color === accent.background && lit.glyph === accent.text, JSON.stringify({ lit, accent }));
      await shoot("waiting");
      if (width > 640 && await page.locator(".rail .brand").count()) {
        await hold(false);
        await page.locator(".rail .brand").hover({ force: true });
        await sleep(250);
        const hover = await look();
        check(`${tag}: pointing at the key shows the menu without the glow`, !hover.image.includes("brand-glow") && hover.mask !== quiet.mask, hover.image);
        await shoot("hover");
      }
      const chip = await page.evaluate(() => {
        const made = window.Icons.cockpitTag("cockpit");
        made.id = "brand-test-chip";
        made.style.cssText = "position: fixed; top: 12px; left: 400px; z-index: 9999";
        document.body.append(made);
        const mark = made.querySelector(".cockpit-mark");
        return { image: getComputedStyle(mark).backgroundImage, glyph: getComputedStyle(mark, "::after").backgroundColor };
      });
      check(`${tag}: the Cockpit tag is the amber marker on dark glass`, chip.image.includes("radial-gradient") && chip.glyph === "rgb(255, 196, 107)", JSON.stringify(chip));
      await page.locator("#brand-test-chip").screenshot({ path: path.join(work, `brand-${tag}-chip.png`) });
      check(`${tag}: no page errors`, errors.length === 0, errors.join("; "));
      await context.close();
    }
    console.error(`screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
  }
  if (results.some((one) => !one.ok)) process.exitCode = 1;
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
