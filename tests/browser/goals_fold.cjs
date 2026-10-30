// Priorities fold away (SPEC UI-41; feedback 326: "Priorities should be collapsable so I can have more space for
// the main content"). Checks, on a copy of the live database:
// - Priorities show open by default, with the chevron on their heading;
// - the chevron folds them to the heading and its count, and at desktop width, with nothing pinned, the side column
//   narrows to a rail and the main column widens by the room it gave up;
// - the fold holds across a reload, as this browser keeps it, and a click on the heading's name opens it again;
// - G P (go to Priorities) opens them folded out, also from another page, and a reload on its address keeps the fold;
// - one press on the chevron right after editing a priority saves the words and folds the list;
// - a press on the heading let go outside the window does not hold the goals' redraws;
// - Board keeps its full side column, and with an item pinned the side column keeps its width, folded or not;
// - at phone width the fold leaves the heading under the work, with no sideways scroll;
// - no page errors.
// Saves a screenshot per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/goals_fold.cjs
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

async function main() {
  const work = workFolder("cockpit-goals-fold-");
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
    const call = async (method, url, body) => {
      const response = await fetch(`${info.origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status} ${await response.text()}`);
      return response.json();
    };
    const state = await call("GET", "/api/state");
    if (!state.goals.length) await call("POST", "/api/goals", { text: "Goals fold: a priority to fold away" });
    // Nothing pinned, so the folded heading is all the side column holds.
    for (const item of state.items.filter((other) => other.pinned_at)) await call("PATCH", `/api/items/${item.id}`, { pinned: false });

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: headers.cookie });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const look = () => page.evaluate(() => {
      const goals = document.getElementById("goals");
      const fold = goals.querySelector(".goals-fold");
      return {
        folded: goals.classList.contains("folded"),
        list: Boolean(goals.querySelector(".goal-list")),
        box: Boolean(goals.querySelector(".quick-box")),
        expanded: fold && fold.getAttribute("aria-expanded"),
        count: goals.querySelector(".section-head .group-count")?.textContent || null,
        side: Math.round(document.querySelector(".side").getBoundingClientRect().width),
        primary: Math.round(document.querySelector(".layout > .primary").getBoundingClientRect().width),
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    await page.goto(`${info.origin}/classic`);
    await page.locator("#goals .goals-fold").waitFor();
    await page.evaluate(() => localStorage.removeItem("cockpit.goalsFolded"));
    await page.reload();
    await page.locator("#goals .goal-list").waitFor();
    const open = await look();
    check("Priorities show open by default, with the chevron on their heading", !open.folded && open.list && open.box && open.expanded === "true", JSON.stringify(open));

    await page.click("#goals .goals-fold");
    const folded = await waitFor(look, (value) => value.folded);
    const goals = (await call("GET", "/api/state")).goals.length;
    check("the chevron folds them to the heading and its count", folded.folded && !folded.list && !folded.box && folded.expanded === "false" && folded.count === String(goals),
      JSON.stringify(folded));
    check("folded with nothing pinned, the side column narrows to a rail and the main column takes the room",
      folded.side <= 60 && folded.primary - open.primary >= open.side - folded.side - 1, `open ${JSON.stringify(open)}, folded ${JSON.stringify(folded)}`);
    await page.screenshot({ path: path.join(work, "goals-fold-1280.png") });

    await page.reload();
    await page.locator("#goals .goals-fold").waitFor();
    await sleep(300);
    const reloaded = await look();
    check("the fold holds across a reload", reloaded.folded && !reloaded.list, JSON.stringify(reloaded));

    await page.click("#goals .section-head h2");
    const named = await waitFor(look, (value) => !value.folded);
    await page.reload();
    await page.locator("#goals .goal-list").waitFor();
    const reopened = await look();
    check("a click on the heading's name opens them again, also after a reload", !named.folded && named.list && !reopened.folded, `${JSON.stringify(named)} ${JSON.stringify(reopened)}`);

    await page.click("#goals .goals-fold");
    await waitFor(look, (value) => value.folded);
    await page.locator("body").click({ position: { x: 5, y: 300 } });
    await page.keyboard.press("g");
    await page.keyboard.press("p");
    // Priorities are on / (VIEW-26): G P goes there from /classic.
    await page.waitForURL(`${info.origin}/#home/goals`);
    await page.locator("#goals .goals-fold").waitFor();
    const jumped = await waitFor(look, (value) => !value.folded);
    check("G P opens Priorities folded out", !jumped.folded && jumped.list, JSON.stringify(jumped));

    // The address still ends in G P's #home/goals: the load that restores it keeps the fold.
    await page.click("#goals .goals-fold");
    await waitFor(look, (value) => value.folded);
    await page.reload();
    await page.locator("#goals .goals-fold").waitFor();
    await sleep(500);
    const routed = await look();
    check("a reload on G P's address keeps the fold", routed.folded && !routed.list, `${page.url()} ${JSON.stringify(routed)}`);

    // One press on the chevron right after editing a priority both saves the words and folds the list.
    await page.click("#goals .goals-fold");
    await page.locator("#goals .goal-list").waitFor();
    const first = (await call("GET", "/api/state")).goals[0];
    const edited = `${first.text} (goals fold check)`;
    await page.locator("#goals .goal-list .field").first().fill(edited);
    await page.click("#goals .goals-fold");
    const afterEdit = await waitFor(look, (value) => value.folded);
    const saved = await waitFor(async () => (await call("GET", "/api/state")).goals.find((goal) => goal.id === first.id).text, (text) => text === edited);
    check("one press right after editing a priority saves it and folds the list", afterEdit.folded && saved === edited, `${JSON.stringify(afterEdit)} saved: ${saved}`);
    await call("PUT", `/api/goals/${first.id}`, { text: first.text });

    // G P from another page opens them too, once the Cockpit page has loaded.
    await page.goto(`${info.origin}/pages`);
    await page.locator("body").click({ position: { x: 5, y: 300 } });
    await page.keyboard.press("g");
    await page.keyboard.press("p");
    await page.waitForURL(/#home\/goals$/);
    await page.locator("#goals .goals-fold").waitFor();
    const across = await waitFor(look, (value) => !value.folded);
    const asked = await page.evaluate(() => sessionStorage.getItem("cockpit.showSection"));
    check("G P from another page opens them folded out, and the ask is used once", !across.folded && across.list && asked === null, `${JSON.stringify(across)} ask left: ${asked}`);

    // A press on the heading that is let go in another window ends its hold when the page loses focus, so the
    // goals redraw again.
    await page.click("#goals .goals-fold");
    await waitFor(look, (value) => value.folded);
    const box = await page.locator("#goals .goals-fold").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const held = await page.evaluate(() => ui.goalsPress);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    const leftHold = await page.evaluate(() => ui.goalsPress);
    await page.mouse.move(5, 300);
    await page.mouse.up();
    check("leaving the window during a press on the heading ends the hold", held === true && leftHold === false, `held ${held}, after blur ${leftHold}`);

    // The band of Messages, Patterns, Your time and Permissions (VIEW-3) spans the page under both columns, whatever the side column's width.
    // G P went to /, the page with the list of items at its left (VIEW-26); the band is the page's from before it.
    await page.goto(`${info.origin}/classic`);
    await page.locator("#goals .goals-fold").waitFor();
    const board = await page.evaluate(() => ({
      band: Math.round(document.querySelector(".side.board").getBoundingClientRect().width),
      main: Math.round(document.querySelector(".layout").getBoundingClientRect().width),
    }));
    check("The band keeps the page's width while Priorities are folded", board.band > board.main - 80, JSON.stringify(board));

    const item = state.items.find((other) => !other.archived && other.stage !== "done");
    await call("PATCH", `/api/items/${item.id}`, { pinned: true });
    try {
      await page.reload();
      await page.locator("#pinned .pin-list").waitFor();
      const pinned = await look();
      check("with an item pinned, the side column keeps its width and Pinned shows above the folded heading",
        pinned.folded && pinned.side > 300, JSON.stringify(pinned));
    } finally {
      await call("PATCH", `/api/items/${item.id}`, { pinned: false });
    }

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.setExtraHTTPHeaders({ cookie: headers.cookie });
    const small = await phone.newPage();
    small.on("pageerror", (error) => errors.push(error.message));
    await small.goto(`${info.origin}/classic`);
    await small.locator("#goals .goals-fold").waitFor();
    await small.evaluate(() => localStorage.removeItem("cockpit.goalsFolded"));
    await small.reload();
    await small.locator("#goals .goal-list").waitFor();
    await small.locator("#goals .goals-fold").scrollIntoViewIfNeeded();
    await small.tap("#goals .goals-fold");
    const phoneLook = await waitFor(() => small.evaluate(() => ({
      folded: document.getElementById("goals").classList.contains("folded"),
      list: Boolean(document.querySelector("#goals .goal-list")),
      side: Math.round(document.querySelector(".side").getBoundingClientRect().width),
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    })), (value) => value.folded);
    check("at phone width a tap folds them to the heading under the work, with no sideways scroll",
      phoneLook.folded && !phoneLook.list && phoneLook.side > 300 && !phoneLook.sideways, JSON.stringify(phoneLook));
    await small.locator("#goals").scrollIntoViewIfNeeded();
    await small.screenshot({ path: path.join(work, "goals-fold-390.png") });

    check("no page errors", errors.length === 0, errors.join(" | "));
    console.error(`screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failedChecks = results.filter((result) => !result.ok);
  console.error(failedChecks.length ? `${failedChecks.length} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failedChecks.length ? 1 : 0;
}

// The value `read` gives once `ok` holds it, or its last value after 5 s.
async function waitFor(read, ok) {
  const end = Date.now() + 5000;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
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
