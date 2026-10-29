// The wrong-model banners on the main page (SPEC SESSION-20), at 1280 px in the light look and 390 px in the dark:
// one red banner per session and model, naming the session, the model it ran on, the one it was started on, how many
// calls and the last one's time; a session still on the other model says how to move it back, one back on the main
// model says so; a long first prompt is cut; nothing is wider than the window.
//
// Serves this checkout with serve_preview.py and adds two rows to each /api/state answer, so the check needs no
// transcript on another model. Prints one line per check, saves each width's banners as wrong-model-<width>.png in
// the work folder, and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/wrong_model.cjs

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

const LAST = new Date(Date.now() - 20 * 60e3).toISOString();
const ROWS = [
  {
    session_id: "33333333-3333-4333-8333-333333333333", name: "Scorer fix", model: "claude-sonnet-5-5", intended: "claude-opus-5-5",
    first: new Date(Date.now() - 40 * 60e3).toISOString(), last: LAST, calls: 12, back: false,
  },
  {
    session_id: "44444444-4444-4444-8444-444444444444",
    name: "Help me make a plan to make attraction (computing the probability A likes B and B likes A) work",
    model: "claude-haiku-5-5", intended: "claude-opus-5-5", first: LAST, last: LAST, calls: 1, back: true,
  },
];

let failures = 0;
function check(ok, words) {
  console.log(`${ok ? "ok  " : "FAIL"} ${words}`);
  if (!ok) failures += 1;
}

async function main() {
  const work = workFolder("cockpit-wrong-model-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  try {
    const info = await harnessUp(work, server);
    for (const [width, scheme] of [[1280, "light"], [390, "dark"]]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      await context.route("**/api/state", async (route) => {
        const response = await route.fetch();
        const state = await response.json();
        await route.fulfill({ response, json: { ...state, wrong_models: ROWS } });
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${info.origin}/classic`, { waitUntil: "networkidle" });
      const at = `${width} px ${scheme}`;
      await page.waitForSelector(".banner.fail .banner-text", { timeout: 15e3 });
      const words = await page.locator("#banner .banner.fail .banner-text").allTextContents();
      const mine = words.filter((text) => text.includes("instead of claude-opus-5-5"));
      check(mine.length === 2, `${at}: a banner per session and model`);
      check(mine[0].startsWith("Session “Scorer fix” ran on claude-sonnet-5-5 instead of claude-opus-5-5: 12 calls, the last at"),
        `${at}: the first names the session, both models and the calls`);
      check(mine[0].includes("/model claude-opus-5-5 in that session moves it back."), `${at}: one still off says how to move it back`);
      check(mine[1].includes("1 call,") && mine[1].includes("It is back on claude-opus-5-5."), `${at}: one back says so`);
      check(mine[1].includes("…") && !mine[1].includes("work instead"), `${at}: a long name is cut`);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(wide <= 0, `${at}: nothing wider than the window (${wide} px over)`);
      await page.evaluate(() => { ui.pendingRender = true; return refresh(); });
      await sleep(300);
      check((await page.locator("#banner .banner-text", { hasText: "instead of claude-opus-5-5" }).count()) === 2, `${at}: a redraw keeps them`);
      check(errors.length === 0, `${at}: no page errors ${errors.join("; ")}`);
      await page.locator("#banner").screenshot({ path: path.join(work, `wrong-model-${width}.png`) });
      // A state poll still on its way would throw once the context is gone.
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
