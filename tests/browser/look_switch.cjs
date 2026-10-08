// The look switch (SPEC UI-29): Look in the header's sweep menu turns the page from the game look to
// the classic look and back, the choice survives a reload and holds on Spec, <html data-look> is set
// before the first paint, and a browser whose storage is blocked shows the game look.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/look_switch.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = "/home/felawinkelmolen/.npm/_npx/abc93a61346c2031/node_modules/playwright";
const CHROMIUM = "/home/felawinkelmolen/.cache/ms-playwright/chromium-1194/chrome-linux/chrome";

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Before any of the page's own scripts: when <html data-look> was first set and which look it held once
// <body> began, to compare with the first paint.
function watchLook() {
  window.__look = { setAt: null, atBody: null };
  const observer = new MutationObserver(() => {
    const root = document.documentElement;
    if (window.__look.setAt === null && root && root.hasAttribute("data-look")) window.__look.setAt = performance.now();
    if (window.__look.atBody === null && document.body) window.__look.atBody = (root && root.dataset.look) || "";
    if (window.__look.setAt !== null && window.__look.atBody !== null) observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-look"] });
}

// In the page: the look as the page holds, keeps and draws it.
function lookNow() {
  const paint = performance.getEntriesByName("first-paint")[0];
  const probe = document.createElement("span");
  probe.style.font = "var(--readout)";
  document.body.append(probe);
  const readout = getComputedStyle(probe).fontFamily;
  probe.remove();
  let kept;
  try {
    kept = localStorage.getItem("cockpit.look");
  } catch {
    kept = "blocked";
  }
  const entry = document.querySelector(".look-entry");
  const raised = entry && [...entry.querySelectorAll(".look-seg > [data-look]")]
    .filter((part) => getComputedStyle(part).boxShadow !== "none").map((part) => part.dataset.look);
  return {
    look: document.documentElement.dataset.look,
    setAt: window.__look.setAt,
    atBody: window.__look.atBody,
    firstPaint: paint ? paint.startTime : null,
    readout,
    kept,
    label: entry && entry.getAttribute("aria-label"),
    raised,
    menuOpen: Boolean(document.querySelector("#sweep-status details[open]")),
  };
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-look-"));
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
    const pageErrors = [];
    const open = async (initScripts) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      for (const script of initScripts) await context.addInitScript(script);
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(error.message));
      return { context, page };
    };
    // Loads a page and waits for its first paint and its first redraw.
    const load = async (page, url, ready) => {
      await page.goto(`${info.origin}${url}`);
      await page.waitForSelector(ready, { state: "attached", timeout: 15e3 });
      await page.waitForFunction(() => performance.getEntriesByName("first-paint").length > 0, null, { timeout: 5e3 });
      return page.evaluate(lookNow);
    };
    const beforePaint = (state) => state.setAt !== null && state.firstPaint !== null && state.setAt <= state.firstPaint;
    const board = "#sweep-status .look-entry";
    const pressLook = async (page) => {
      await page.click("#sweep-status summary");
      await page.click(board);
      return page.evaluate(lookNow);
    };

    const { context, page } = await open([watchLook]);
    let state = await load(page, "/", board);
    check("nothing kept: the game look", state.atBody === "game" && state.kept === null && state.readout.includes("Departure Mono"), JSON.stringify(state));
    check("the game look is set before the first paint", beforePaint(state), JSON.stringify(state));
    check("the menu raises Game", String(state.raised) === "game" && /game is on/.test(state.label), JSON.stringify(state));

    state = await pressLook(page);
    check("Look switches to classic at once", state.look === "classic" && state.readout.includes("Inter") && !state.readout.includes("Departure"), JSON.stringify(state));
    check("the choice is kept", state.kept === "classic", JSON.stringify(state));
    check("the menu stays open and raises Classic", state.menuOpen && String(state.raised) === "classic" && /classic is on/.test(state.label), JSON.stringify(state));

    state = await load(page, "/", board);
    check("after a reload: still classic", state.atBody === "classic" && state.look === "classic", JSON.stringify(state));
    check("the classic look is set before the first paint", beforePaint(state), JSON.stringify(state));

    state = await load(page, "/spec", "#doc > *");
    check("Spec follows the choice", state.atBody === "classic" && state.readout.includes("Inter"), JSON.stringify(state));

    await load(page, "/", board);
    state = await pressLook(page);
    check("Look switches back to game", state.look === "game" && state.kept === "game" && state.readout.includes("Departure Mono"), JSON.stringify(state));
    state = await load(page, "/", board);
    check("after a reload: still game", state.atBody === "game", JSON.stringify(state));
    await context.close();

    // A browser that blocks storage: every access throws.
    const blocked = await open([watchLook, () => {
      Object.defineProperty(window, "localStorage", { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
    }]);
    state = await load(blocked.page, "/", board);
    check("blocked storage: the game look", state.atBody === "game" && state.kept === "blocked", JSON.stringify(state));
    state = await pressLook(blocked.page);
    check("blocked storage: Look still switches this page", state.look === "classic", JSON.stringify(state));
    await blocked.context.close();

    check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok);
  console.error(`${results.length - failed.length}/${results.length} checks passed; work dir ${work}`);
  process.exitCode = failed.length ? 1 : 0;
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
