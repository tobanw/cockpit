// The user drags a goal to its place (SPEC CONTROL-11; feedback 319: "moving these around is clunky would be
// better being able to drag"). On a copy of the live data with four goals of this run's own, at 1440 px with a
// mouse and at 390 px with a finger:
// - a press on the place that does not move, and a drag that ends where it started, move nothing;
// - dragging the fourth goal by its place number up between the first two moves it there with one move call, on
//   the page and on the server, also when a goal was added on the server while it was held;
// - while a goal is dragged a poll's redraw leaves the list alone, and no tooltip covers it;
// - a drag right after typing in another goal's box moves the goal and saves the words;
// - with the mouse, a drag while feedback picks a part moves nothing;
// - at 390 px there is no sideways scroll, and there are no page errors.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/goal_drag.cjs [screenshot folder]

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

async function main() {
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-goal-drag-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" };
    const user = (method, url, body) => call(info.origin, cookie, method, url, body);
    browser = await chromium.launch({ executablePath: CHROMIUM });

    for (const [width, finger] of [[1440, false], [390, true]]) {
      const where = finger ? "390 px, finger" : "1440 px, mouse";
      // Only this round's four goals, so the list is short and known.
      for (const goal of await user("GET", "/api/goals")) await user("POST", `/api/goals/${goal.id}/drop`);
      // Each new goal goes on top, so D, C, B, A were added to read A, B, C, D.
      const made = {};
      for (const name of ["D", "C", "B", "A"]) made[name] = (await user("POST", "/api/goals", { text: `Goal ${name}` })).id;

      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: finger, isMobile: finger });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      const moves = [];
      page.on("request", (request) => { if (/\/api\/goals\/\d+\/move$/.test(request.url())) moves.push(JSON.parse(request.postData())); });
      await page.goto(`${info.origin}/classic`);
      const list = page.locator("#goals .goal-list");
      await list.waitFor({ timeout: 30000 });
      // The first polls redraw the list a few times after the page loads; the drags start once it is still.
      await sleep(1500);
      await page.evaluate(() => document.querySelector("#goals .goal-list").scrollIntoView({ block: "center" }));
      const order = () => page.evaluate(() => [...document.querySelectorAll("#goals .goal-list li .field")].map((field) => field.value));
      check(`${where}: the goals read A, B, C, D`, (await order()).join() === "Goal A,Goal B,Goal C,Goal D", (await order()).join());

      const touch = finger ? await context.newCDPSession(page) : null;
      const place = async (index) => {
        // Sections above the list can grow as polls land, so the list is brought to the middle again first.
        const box = await page.evaluate((at) => {
          document.querySelector("#goals .goal-list").scrollIntoView({ block: "center" });
          const rect = document.querySelectorAll("#goals .goal-list li .goal-place")[at].getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width };
        }, index);
        return { x: box.x + box.width / 2, y: box.y + 10 };
      };
      // A press at `from` (a finger is 24 px across, as touch adjustment sees it), moved in steps to each y of `path`, then let go (or held when `hold`).
      const drag = async (from, path, hold) => {
        if (finger) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y, radiusX: 12, radiusY: 12 }] });
          for (const y of path) {
            for (let step = 1; step <= 6; step++) {
              await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x, y: from.y + ((y - from.y) * step) / 6, radiusX: 12, radiusY: 12 }] });
              await sleep(16);
            }
            from = { x: from.x, y };
          }
          if (!hold) await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          await page.mouse.move(from.x, from.y);
          await page.mouse.down();
          for (const y of path) await page.mouse.move(from.x, y, { steps: 6 });
          if (!hold) await page.mouse.up();
        }
      };
      // The goals panel, as the page shows it now; a picture of the whole page waits for it to be still, which
      // a page this busy rarely is.
      const shoot = async (name) => {
        if (!shots) return;
        const clip = await page.evaluate(() => {
          document.querySelector("#goals .goal-list").scrollIntoView({ block: "center" });
          const rect = document.querySelector("#goals").getBoundingClientRect();
          return { x: rect.x, y: Math.max(0, rect.y), width: rect.width, height: Math.min(rect.height, window.innerHeight - Math.max(0, rect.y)) };
        });
        await page.screenshot({ path: path.join(shots, `${name}.png`), clip, timeout: 30000 });
      };
      const release = async () => {
        if (finger) await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        else await page.mouse.up();
      };

      // A press that does not move, then a drag that comes back to where it started.
      const third = await place(2);
      await drag(third, []);
      await drag(third, [third.y + 40, third.y]);
      await sleep(400);
      check(`${where}: a press, or a drag back to its start, moves nothing`, moves.length === 0 && (await order()).join() === "Goal A,Goal B,Goal C,Goal D", JSON.stringify(moves));

      // The fourth goal, dragged up between the first and the second and held there past the page's 3 s hold after
      // a press, while goal E is added on top on the server and a poll brings it in; then let go. The drop counts
      // places as the server has them, so D goes right after A: E, A, D, B, C.
      const fourth = await place(3);
      const second = await place(1);
      await drag(fourth, [second.y - 4], true);
      await page.evaluate(() => { window.draggedRow = document.querySelector("#goals .goal-list li.dragging"); });
      await sleep(3500);
      await user("POST", "/api/goals", { text: "Goal E" });
      await page.evaluate(() => refresh());
      await sleep(500);
      const held = await page.evaluate(() => ({
        dragging: ui.goalDrag !== null,
        kept: window.draggedRow?.isConnected === true,
        inState: ui.state.goals.some((goal) => goal.text === "Goal E"),
        tip: !document.querySelector("body > .tip").hidden,
      }));
      const during = await order();
      check(`${where}: while the goal is held, a poll with a new goal leaves the list alone, and no tooltip shows`,
        held.dragging && held.kept && held.inState && !held.tip && during.join() === "Goal A,Goal D,Goal B,Goal C", `${JSON.stringify(held)} ${during.join()}`);
      await shoot(`drag-${width}`);
      await release();
      for (let at = 0; moves.length === 0 && at < 30; at++) await sleep(100);
      await sleep(300);
      check(`${where}: letting go sends one move, to place 3 after A`, moves.length === 1 && moves[0].position === 3, JSON.stringify(moves));
      check(`${where}: the page reads E, A, D, B, C`, (await order()).join() === "Goal E,Goal A,Goal D,Goal B,Goal C", (await order()).join());
      let stored = await user("GET", "/api/goals");
      check(`${where}: the server reads E, A, D, B, C`, stored.map((goal) => goal.text).join() === "Goal E,Goal A,Goal D,Goal B,Goal C", stored.map((goal) => goal.text).join());
      check(`${where}: the moved goal is goal D`, stored[2].id === made.D, "another goal is third");
      await shoot(`dropped-${width}`);

      // Words typed into B's box, then C dragged to the top: the press saves B's words, and the drag still goes.
      await page.evaluate(() => document.querySelectorAll("#goals .goal-list li .field")[3].focus());
      await page.keyboard.press("End");
      await page.keyboard.type(" now");
      const fifth = await place(4);
      const top = await place(0);
      await drag(fifth, [top.y - 12]);
      for (let at = 0; moves.length === 1 && at < 30; at++) await sleep(100);
      await sleep(500);
      stored = await user("GET", "/api/goals");
      check(`${where}: after typing in a goal's box, a drag still moves a goal and the words are saved`,
        moves.length === 2 && moves[1].position === 1 && stored.map((goal) => goal.text).join() === "Goal C,Goal E,Goal A,Goal D,Goal B now",
        `${JSON.stringify(moves)} ${stored.map((goal) => goal.text).join()}`);

      if (!finger) {
        // While feedback picks a part (key F), a drag on a place moves nothing.
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press("f");
        const picking = await page.evaluate(() => ui.picking);
        const last = await place(4);
        await drag(last, [top.y - 12]);
        await sleep(500);
        await page.keyboard.press("Escape");
        check(`${where}: while feedback picks a part, a drag moves nothing`, picking === "feedback" && moves.length === 2, `picking ${picking}, ${JSON.stringify(moves)}`);

        // Goal F added from the page, its save held back: until it lands, a drag moves nothing.
        let landed;
        const held = new Promise((resolve) => { landed = resolve; });
        await page.route("**/api/goals", async (route) => {
          if (route.request().method() === "POST") await held;
          await route.continue();
        });
        await page.evaluate(() => document.querySelector('#goals .quick-box textarea').focus());
        await page.keyboard.type("Goal F");
        await page.keyboard.press("Control+Enter");
        await sleep(300);
        const pending = await page.evaluate(() => drawn(ui.state).goals.some((goal) => typeof goal.id === "string"));
        const sixth = await place(5);
        const atTop = await place(1);
        await drag(sixth, [atTop.y - 12]);
        await sleep(500);
        landed();
        for (let at = 0; at < 30 && !(await page.evaluate(() => ui.state.goals.some((goal) => goal.text === "Goal F"))); at++) await sleep(100);
        check(`${where}: while an added goal is still being saved, a drag moves nothing`, pending && moves.length === 2, `pending ${pending}, ${JSON.stringify(moves)}`);
      } else {
        // A second finger on another place while the first drags: the first drag goes on alone and lands.
        const before = (await user("GET", "/api/goals")).map((goal) => goal.text);
        const lower = await place(4);
        const upper = await place(2);
        const other = await place(1);
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: lower.x, y: lower.y, radiusX: 12, radiusY: 12, id: 1 }] });
        for (let step = 1; step <= 6; step++) {
          const y = lower.y + ((upper.y - 4 - lower.y) * step) / 6;
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: lower.x, y, radiusX: 12, radiusY: 12, id: 1 }] });
          await sleep(16);
        }
        const touching = { x: lower.x, y: upper.y - 4, radiusX: 12, radiusY: 12, id: 1 };
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touching, { x: other.x, y: other.y, radiusX: 12, radiusY: 12, id: 2 }] });
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [touching, { x: other.x, y: other.y + 60, radiusX: 12, radiusY: 12, id: 2 }] });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [touching] });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        for (let at = 0; moves.length === 2 && at < 30; at++) await sleep(100);
        await sleep(500);
        const after = (await user("GET", "/api/goals")).map((goal) => goal.text);
        const expected = [...before.slice(0, 2), before[4], ...before.slice(2, 4)].join();
        const lifted = await page.evaluate(() => [ui.goalDrag, document.querySelectorAll("#goals li.dragging").length]);
        check(`${where}: a second finger leaves the first drag alone`, moves.length === 3 && after.join() === expected && lifted[0] === null && lifted[1] === 0,
          `${JSON.stringify(moves)} ${after.join()} (wanted ${expected}) ${JSON.stringify(lifted)}`);
      }

      if (finger) {
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(`${where}: no sideways scroll`, sideways <= 0, `${sideways}px wider`);
      }
      check(`${where}: no page errors`, errors.length === 0, errors.join(" | "));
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

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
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
