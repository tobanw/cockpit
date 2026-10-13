// The look switch (SPEC UI-29): Look in the header's sweep menu turns the page from the game look to
// the classic look and back, the choice survives a reload and holds on Spec, <html data-look> is set
// before the first paint, and a browser whose storage is blocked shows the game look.
// Then Claude usage's pace colours (SPEC UI-12) in both looks and both themes: each window's share used
// and its gauge's lit cells take its pace's colour (green under, orange near, red over), every value
// meets WCAG AA on the ground under it, the orange stands apart from the amber and the red, old numbers
// keep their colours with the gauge dimmed, and no window changes width (UI-16).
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
const PLAYWRIGHT = require("path").join(require("os").homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = require("path").join(require("os").homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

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
    .filter((part) => getComputedStyle(part).backgroundColor !== "rgba(0, 0, 0, 0)").map((part) => part.dataset.look);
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

// The usage colours, each window's ground and the tokens they should match, read off the page as sRGB.
function usageNow() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (colour) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = colour;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const onto = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  // The backgrounds from the element up to the first opaque one, laid over each other.
  const ground = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const colour = rgba(getComputedStyle(node).backgroundColor);
      if (colour[3] > 0) layers.push(colour);
      if (colour[3] >= 1) break;
    }
    return layers.reduceRight((under, top) => onto(top, under), [255, 255, 255, 1]);
  };
  const token = (name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const colour = rgba(getComputedStyle(probe).color);
    probe.remove();
    return colour;
  };
  // A gauge's lit cells: the first colour of its stripes (game) or its fill (classic).
  const lit = (el) => {
    const style = getComputedStyle(el);
    const stripe = style.backgroundImage.match(/(?:rgba?|oklch|oklab|lab|lch|color)\([^()]*\)/);
    return rgba(stripe ? stripe[0] : style.backgroundColor);
  };
  // The classic look fills a "near" gauge with a brighter orange than its text; the game look uses one.
  const fill = getComputedStyle(document.documentElement).getPropertyValue("--lamp-orange-fill").trim() ? "--lamp-orange-fill" : "--lamp-orange";
  return {
    stale: Boolean(document.querySelector("#usage .usage.stale")),
    tokens: { under: token("--lamp-green"), near: token("--lamp-orange"), over: token("--lamp-red"), amber: token("--lamp-amber") },
    fills: { under: token("--lamp-green"), near: token(fill), over: token("--lamp-red") },
    windows: [...document.querySelectorAll("#usage .usage-window")].map((win) => ({
      pace: ["under", "near", "over"].find((pace) => win.classList.contains(pace)) || null,
      value: rgba(getComputedStyle(win.querySelector(".usage-value")).color),
      ground: ground(win.querySelector(".usage-value")),
      lit: lit(win.querySelector(".usage-used")),
      barOpacity: Number(getComputedStyle(win.querySelector(".usage-bar")).opacity),
      width: win.getBoundingClientRect().width,
    })),
  };
}

// WCAG contrast and the OKLab distance of two sRGB colours.
function linear(channel) {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
function contrast(a, b) {
  const lum = ([r, g, b2]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b2);
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function oklab([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map(linear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
const distance = (a, b) => Math.hypot(...oklab(a).map((v, i) => v - oklab(b)[i]));
const same = (a, b) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= 2);

// One account's report in the harness's rate-limits file, both windows half gone: 30 % used is
// "under", 55 % "near" and 70 % "over" (usage.pace). `ago`: how many seconds before now it was reported.
function writeUsage(work, fiveHour, sevenDay, ago) {
  const now = Date.now() / 1000;
  const record = {
    account: { emailAddress: "look-test@example.com", displayName: "Look test", organizationType: "claude_max" },
    rate_limits: {
      five_hour: { used_percentage: fiveHour, resets_at: Math.round(now + 2.5 * 3600) },
      seven_day: { used_percentage: sevenDay, resets_at: Math.round(now + 3.5 * 86400) },
    },
    captured_at: Math.round(now - ago),
    session_id: "00000000-0000-4000-8000-000000000000",
    config_dir: "/nonexistent",
  };
  fs.writeFileSync(path.join(work, "rate-limits.json"), JSON.stringify({ accounts: { "look-test@example.com": record } }));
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
    // Opens the menu and presses the entry's label: a press outside the looks' names switches the look.
    const pressLook = async (page) => {
      await page.click("#sweep-status summary");
      await page.click(`${board} > .menu-label`);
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

    // A click on a look's name picks that look, so pressing the one already on keeps it.
    const pressSegment = async (look) => {
      await page.click(`${board} .look-seg > [data-look="${look}"]`);
      return page.evaluate(lookNow);
    };
    state = await pressSegment("classic");
    check("Classic pressed while on: classic stays", state.look === "classic" && state.kept === "classic" && String(state.raised) === "classic", JSON.stringify(state));
    state = await pressSegment("game");
    check("Game pressed: the game look", state.look === "game" && state.kept === "game" && state.menuOpen && String(state.raised) === "game", JSON.stringify(state));
    state = await pressSegment("game");
    check("Game pressed while on: game stays", state.look === "game" && state.kept === "game", JSON.stringify(state));
    state = await pressSegment("classic");
    check("Classic pressed: the classic look", state.look === "classic" && state.kept === "classic" && String(state.raised) === "classic", JSON.stringify(state));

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

    // Usage: a fresh report with one window under and one near, then a report 40 minutes old with one
    // over and one under, in each look and theme.
    const combos = [["game", "light"], ["game", "dark"], ["classic", "light"], ["classic", "dark"]];
    const rounds = [
      { name: "fresh", usage: [30, 55, 0], paces: ["under", "near"] },
      { name: "40 min old", usage: [70, 30, 40 * 60], paces: ["over", "under"] },
    ];
    const widths = {};
    for (const round of rounds) {
      writeUsage(work, ...round.usage);
      for (const [look, scheme] of combos) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
        await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
        await context.addInitScript((kept) => localStorage.setItem("cockpit.look", kept), look);
        const page = await context.newPage();
        page.on("pageerror", (error) => pageErrors.push(error.message));
        await page.goto(`${info.origin}/`);
        await page.waitForSelector(`#usage .usage-window.${round.paces[0]} + .usage-window.${round.paces[1]}`, { state: "attached", timeout: 15e3 });
        await page.evaluate(() => document.fonts.ready);
        const usage = await page.evaluate(usageNow);
        await context.close();
        const where = `${look} ${scheme}, ${round.name}`;
        const paces = usage.windows.map((win) => win.pace);
        check(`usage ${where}: windows ${round.paces.join(" and ")}`, String(paces) === String(round.paces), JSON.stringify(paces));
        const figures = [];
        for (const win of usage.windows) {
          const want = usage.tokens[win.pace];
          const wantFill = usage.fills[win.pace];
          const ratio = contrast(win.value, win.ground);
          const fillRatio = contrast(win.lit, win.ground);
          figures.push(`${win.pace} ${ratio.toFixed(2)}:1, gauge ${fillRatio.toFixed(2)}:1 on rgb(${win.ground.slice(0, 3).map(Math.round).join(",")})`);
          check(`usage ${where}: ${win.pace} share used in its colour`, same(win.value, want), `value ${win.value} token ${want}`);
          check(`usage ${where}: ${win.pace} gauge cells in its colour`, same(win.lit, wantFill), `cells ${win.lit} token ${wantFill}`);
          check(`usage ${where}: ${win.pace} share used meets AA (${ratio.toFixed(2)}:1)`, ratio >= 4.5, `${ratio.toFixed(2)}:1`);
          check(`usage ${where}: ${win.pace} gauge cells meet 3:1 (${fillRatio.toFixed(2)}:1)`, fillRatio >= 3, `${fillRatio.toFixed(2)}:1`);
        }
        console.error(`    ${where}: ${figures.join("; ")}`);
        // The share used is text, held to AA, which leaves its orange nearer the amber and the red; the
        // gauge's fill, a graphic, stands further from both.
        const { near, over, amber } = usage.tokens;
        check(`usage ${where}: orange share apart from amber (${distance(near, amber).toFixed(3)}) and red (${distance(near, over).toFixed(3)})`,
          distance(near, amber) >= 0.06 && distance(near, over) >= 0.06, `OKLab distance to amber ${distance(near, amber)}, to red ${distance(near, over)}`);
        const nearFill = usage.fills.near;
        check(`usage ${where}: orange gauge apart from amber (${distance(nearFill, amber).toFixed(3)}) and red (${distance(nearFill, over).toFixed(3)})`,
          distance(nearFill, amber) >= 0.085 && distance(nearFill, over) >= 0.085, `OKLab distance to amber ${distance(nearFill, amber)}, to red ${distance(nearFill, over)}`);
        const stale = round.name !== "fresh";
        check(`usage ${where}: ${stale ? "old numbers keep their colours, gauge dimmed" : "fresh numbers, gauge at full strength"}`,
          usage.stale === stale && usage.windows.every((win) => win.barOpacity === (stale ? 0.5 : 1)), JSON.stringify(usage.windows.map((win) => win.barOpacity)));
        const key = `${look} ${scheme}`;
        const now = usage.windows.map((win) => win.width);
        if (widths[key]) check(`usage ${key}: no window changes width`, String(widths[key]) === String(now), `${widths[key]} then ${now}`);
        widths[key] = now;
      }
    }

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
