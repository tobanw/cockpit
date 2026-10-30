// Bare web addresses in a step's text are links (SPEC UI-38; feedback 260 on step 415). Takes step 415 back
// into the queue on a copy of the live data, presses play on its card, and checks its body at 1440 and 390 px:
// - every web address in the body is a link: the bare dev link, the Markdown links, and the screenshot,
//   which is not loaded and whose words open it;
// - the dev link stops before the full stop that ends its sentence;
// - pressing each link opens its address in a new tab (outside addresses get an empty stand-in page);
// - no page errors.
// Saves a screenshot of the card per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/bare_links.cjs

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

const STEP = 415;
const DEV_LINK = "https://dev-admin.keeper.ai/algo/attraction-scatter?selected_user=16222&match_user=2185393";
const SCREENSHOT = "https://github.com/Keeper-Dating/admin-portal/blob/175fcab6fc35cd11888fc971c3c700446d1f5567/14-pair-no-rated-photos.png?raw=true";
const SCREENSHOT_WORDS = "Pair view: Alice rated none of Bob's photos";

async function main() {
  const work = workFolder("cockpit-bare-links-");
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
    if (state.with_agents.some((step) => step.id === STEP)) {
      const back = await fetch(`${info.origin}/api/steps/${STEP}/return`, { method: "POST", headers, body: "{}" });
      check(`step ${STEP} comes back into the queue`, back.ok, `HTTP ${back.status}: ${await back.text()}`);
    }
    const after = await fetch(`${info.origin}/api/state`, { headers }).then((response) => response.json());
    const step = after.queue.concat(after.ready_next).find((one) => one.id === STEP);
    if (!step) throw new Error(`step ${STEP} is not in the queue of the copied database`);
    // Each address in the Markdown source, less the punctuation that ends its sentence; & as the page has it.
    const expected = [...new Set((step.body.match(/https?:\/\/[^\s)\]]+/g) || []).map((url) => url.replace(/[.,;:!?]+$/, "")))];

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      await context.setExtraHTTPHeaders({ cookie: headers.cookie });
      // Outside addresses open an empty stand-in page, so the check needs no network.
      await context.route((url) => url.origin !== info.origin, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "" }));
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/classic`);
      const card = page.locator(`[data-step="${STEP}"]:visible`).first();
      await card.waitFor();
      // Next up veils the body until the user presses play (its timer starts, and stays running for the next
      // width); a queue row opens on its title.
      if (await card.locator(".veil-play").count()) await card.locator(".veil-play").click();
      else if (!(await card.locator(".prose.body").count())) await card.locator(".row-title").first().click();
      await card.locator(".veiled").waitFor({ state: "detached" });
      const body = card.locator(".prose.body").first();
      await body.locator(`a[href="${DEV_LINK}"]`).waitFor();
      const links = await body.evaluate((el) => [...el.querySelectorAll("a[href^='http']")].map((a) => ({
        href: a.getAttribute("href"),
        words: a.textContent,
        after: a.nextSibling ? a.nextSibling.textContent.slice(0, 1) : "",
      })));
      const hrefs = links.map((link) => link.href);
      const missing = expected.filter((url) => !hrefs.includes(url));
      check(`${width} px: every web address in the body is a link (${expected.length})`, missing.length === 0, `not links: ${missing.join(", ")}`);
      const shotLink = links.find((link) => link.href === SCREENSHOT);
      check(`${width} px: the screenshot's words open it`, shotLink && shotLink.words === SCREENSHOT_WORDS, JSON.stringify(shotLink));
      const dev = links.find((link) => link.href === DEV_LINK);
      check(`${width} px: the dev link stops before the full stop`, dev && dev.words === DEV_LINK && dev.after === ".", JSON.stringify(dev));

      const opened = [];
      for (const [index, link] of links.entries()) {
        const anchor = body.locator("a[href^='http']").nth(index);
        const [tab] = await Promise.all([context.waitForEvent("page"), anchor.click()]);
        await tab.waitForLoadState();
        if (tab.url() === new URL(link.href).href) opened.push(link.href);
        await tab.close();
      }
      check(`${width} px: pressing each link opens its address`, opened.length === links.length,
        `opened ${opened.length} of ${links.length}: ${hrefs.filter((href) => !opened.includes(href)).join(", ")}`);

      const shot = path.join(work, `bare-links-${width}.png`);
      await body.locator(`a[href="${DEV_LINK}"]`).scrollIntoViewIfNeeded();
      await card.screenshot({ path: shot });
      console.error(`  screenshot ${shot}`);
      check(`${width} px: no page errors`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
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
