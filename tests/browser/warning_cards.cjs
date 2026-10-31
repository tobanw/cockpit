// The warnings at the top of the main page as cards (SPEC UI-52), at 1280 px in the light look and 390 px in the dark:
// every kind at once (a signed-out Claude account, one whose sign-in ends soon, gcloud signed out, a session on the
// wrong model, a warning the server sends, an account problem, the question about the user's team). Each is a card;
// red ones come first, then amber, then the question; the red and amber cards glow and the question does not; with
// reduced motion the glow holds still; the cards head the card column, above the step; nothing is wider than the
// window.
//
// Serves this checkout with serve_preview.py and fills each /api/state answer with the warnings, so the check needs
// no signed-out account. Prints one line per check, saves each width's page as warning-cards-<width>.png in the work
// folder, and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/warning_cards.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const AGO = new Date(Date.now() - 20 * 60e3).toISOString();
// In the order the server sends them; the page puts red first.
const WARNINGS = {
  warnings: ["The sweep that started at 03:10 UTC last wrote at 03:12 UTC and stopped without finishing."],
  account_problems: [{ text: "The work account has stopped sharing skills with the personal account.", detail: "/home/u/.claude-work/skills\n/home/u/.claude/skills" }],
  team: null,
  claude_sign_ins: [
    { account: "personal", signed_out: false, text: "The personal Claude account's sign-in ends Sat 31 Oct 18:00 UTC." },
    { account: "work", signed_out: true, text: "The work Claude account is signed out: its sessions answer \"Login expired\" and new sessions go to the other account." },
  ],
  gcloud: { ok: false, since: AGO, error: "Reauthentication required" },
  wrong_models: [{
    session_id: "33333333-3333-4333-8333-333333333333", name: "Scorer fix", model: "claude-sonnet-5-5", intended: "claude-opus-5-5",
    first: AGO, last: AGO, calls: 12, back: false,
  }],
};
// What each card's line starts with, top to bottom.
const ORDER = [
  ["fail", "The work Claude account is signed out"],
  ["fail", "gcloud is signed out since"],
  ["fail", "Session “Scorer fix” ran on claude-sonnet-5-5"],
  ["soon", "The personal Claude account's sign-in ends"],
  ["soon", "The sweep that started at 03:10 UTC"],
  ["soon", "The work account has stopped sharing skills"],
  ["question", "Who do you work with most closely?"],
];

let failures = 0;
function check(ok, words) {
  console.log(`${ok ? "ok  " : "FAIL"} ${words}`);
  if (!ok) failures += 1;
}

async function main() {
  const work = workFolder("cockpit-warning-cards-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  try {
    const info = await harnessUp(work, server);
    for (const [width, scheme, motion] of [[1280, "light", "no-preference"], [390, "dark", "reduce"]]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, reducedMotion: motion });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      await context.route("**/api/state", async (route) => {
        // A poll still on its way when the context closes has nothing to answer.
        const response = await route.fetch().catch(() => null);
        if (!response) return;
        const state = await response.json();
        await route.fulfill({ response, json: { ...state, ...WARNINGS } }).catch(() => {});
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${info.origin}/`, { waitUntil: "load", timeout: 120e3 });
      const at = `${width} px ${scheme}`;
      await page.waitForSelector(".primary > #banner .warn-card", { timeout: 60e3 });
      await sleep(400);
      const cards = await page.evaluate(() => [...document.querySelectorAll("#banner > *")].map((card) => ({
        card: card.classList.contains("card") && card.classList.contains("warn-card"),
        tone: ["fail", "soon", "question"].find((tone) => card.classList.contains(tone)) || "",
        line: card.querySelector(".warn-title")?.textContent || "",
        glow: getComputedStyle(card, "::after").animationName,
        halo: getComputedStyle(card, "::after").content !== "none",
      })));
      check(cards.length === ORDER.length && cards.every((card) => card.card), `${at}: every warning is a card (${cards.length})`);
      check(ORDER.every(([tone, line], index) => cards[index]?.tone === tone && cards[index].line.startsWith(line)),
        `${at}: red first, then amber, then the question ${JSON.stringify(cards.map((card) => [card.tone, card.line.slice(0, 30)]))}`);
      const warn = cards.filter((card) => card.tone !== "question");
      if (motion === "reduce") {
        check(warn.every((card) => card.halo && card.glow === "none"), `${at}: with reduced motion the glow holds still`);
      } else {
        check(warn.every((card) => card.halo && card.glow === "warn-glow"), `${at}: the red and amber cards glow`);
        // A redraw draws new cards; their glow carries on from where the old ones were, so it does not jump.
        // A new animation has no effect until it is ready, so the halo is read once the glows are running.
        const glowAfterRedraw = await page.evaluate(async () => {
          const running = () => Promise.all(document.getAnimations().filter((one) => one.animationName === "warn-glow").map((one) => one.ready));
          const halo = () => Number(getComputedStyle(document.querySelector("#banner .warn-card.fail"), "::after").opacity);
          await running();
          const before = halo();
          const old = document.querySelector("#banner .warn-card.fail");
          renderBanner(ui.state);
          await running();
          return { before, after: halo(), replaced: document.querySelector("#banner .warn-card.fail") !== old };
        });
        check(glowAfterRedraw.replaced && Math.abs(glowAfterRedraw.after - glowAfterRedraw.before) < 0.1,
          `${at}: a redraw keeps the glow where it was ${JSON.stringify(glowAfterRedraw)}`);
      }
      check(!cards.at(-1).halo, `${at}: the question does not glow`);
      // The cards head the card column: the step under them, the rail at the top of the page.
      const place = await page.evaluate(() => {
        const column = document.querySelector("#banner").parentElement;
        const shown = [...column.children].filter((child) => child.getBoundingClientRect().height > 0);
        const banner = document.querySelector("#banner").getBoundingClientRect();
        const next = document.querySelector("#next")?.getBoundingClientRect();
        return { first: shown[0]?.id || String(shown[0]?.className), above: !next || next.height === 0 || banner.bottom <= next.top,
          rail: document.querySelector(".rail")?.getBoundingClientRect().top ?? 0 };
      });
      check(place.above, `${at}: the cards sit above the step`);
      check(["banner", "timer", "phone-bar"].includes(place.first), `${at}: the cards head the card column (${place.first})`);
      check(place.rail === 0, `${at}: the rail starts at the top (${place.rail} px)`);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(wide <= 0, `${at}: nothing wider than the window (${wide} px over)`);
      // Buttons and closes work as before.
      check(await page.locator("#banner .warn-card.fail .warn-actions button", { hasText: "Sign in to work" }).count() === 1, `${at}: the signed-out card keeps its button`);
      check(await page.locator("#banner .warn-card.fail .warn-close button").count() === 1, `${at}: the wrong-model card keeps its close`);
      check(await page.locator("#banner .team-ask textarea").count() === 1, `${at}: the question keeps its field`);
      check(errors.length === 0, `${at}: no page errors ${errors.join("; ")}`);
      await page.screenshot({ path: path.join(work, `warning-cards-${width}.png`), fullPage: width > 600 });
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  } finally {
    await browser.close();
    server.kill();
  }
  console.error(`${failures} failed; work dir ${work}`);
  process.exitCode = failures ? 1 : 0;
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
