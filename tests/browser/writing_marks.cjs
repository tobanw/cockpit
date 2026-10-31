// Good writing and Hard to understand are two icons on a step card, one press each (SPEC FEEDBACK-8, feedback on step 766).
// Checks, at 320, 390 and 1280 px in the light and the dark theme:
// - Next up's card shows both icons in its row of keys, visible and not clipped, with their words as tooltips;
// - Good writing is drawn in green and Hard to understand in red;
// - the More menu no longer lists them;
// - every key of the card's action row stays inside the card, with short answers and with three long ones;
// - a press on each keeps the step as an example with that verdict, with no notice (feedback 366);
// - a press shows at once: the key is pressed while Cockpit has the request, settles once it kept the mark, and the
//   other verdict replaces it (one example per step text); pressing the pressed key again clears the mark (feedback
//   366); a refused press comes back up with an error; after a reload the kept verdict shows pressed (feedback 358,
//   at 390 and 1280 px);
// - the page does not scroll sideways, and has no page errors.
// Saves a screenshot of the top of the page per width and theme in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs)
// and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/writing_marks.cjs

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
// The harness's agent token and second fake session (tests/conftest.py).
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const TOKEN = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "writing-marks-test" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = workFolder("writing-marks-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const cookie = { cookie: `${info.name}=${info.value}`, origin: info.origin };
    const agent = (method, url, body) => call(info.origin, { ...TOKEN, "content-type": "application/json" }, method, url, JSON.stringify(body));
    const user = (method, url, body) => call(info.origin, { ...cookie, "content-type": "application/json" }, method, url,
      body === undefined ? undefined : JSON.stringify(body));

    // The copied database's open steps are snoozed, so this run's step is Next up.
    const copied = await user("GET", "/api/state");
    await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
    const run = Date.now();
    const key = `note:writing-marks-${run}`;
    await agent("PUT", "/api/items", { key, title: "Rate this step's writing", project: "cockpit", priority: "urgent" });
    const answer = await agent("POST", "/api/steps", {
      item_key: key, need: `marks-${run}`, ask: "Is this step easy to read?", score: 100, session_id: SESSION_B,
      body: "Say yes or no.", answers: ["Yes", "No"],
    });
    const stepId = answer.step.id;
    // A second item whose step has three long answers, the case that crowds the row most beside Task done.
    const longKey = `note:writing-marks-long-${run}`;
    await agent("PUT", "/api/items", { key: longKey, title: "Rate long answers", project: "cockpit", priority: "high" });
    const longAnswer = await agent("POST", "/api/steps", {
      item_key: longKey, need: `marks-long-${run}`, ask: "Which version reads better?", score: 90, session_id: SESSION_B,
      body: "Pick one.", answers: ["The first version, with the table", "The second version, with the list", "Neither; write it again"],
    });
    const longStep = longAnswer.step.id;

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const [width, height, scheme] of [[320, 740, "light"], [390, 844, "light"], [390, 844, "dark"], [641, 900, "light"], [1001, 900, "light"], [1280, 900, "light"], [1280, 900, "dark"]]) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
      const at = `${width} px, ${scheme}`;
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      // Each action waits for the page to settle after it, which takes minutes on a busy devbox.
      page.setDefaultTimeout(180e3);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/classic`);
      const card = page.locator(`#next [data-step="${stepId}"]`).first();
      // The first drawing can take a while on a busy devbox.
      await card.waitFor({ timeout: 120e3 });
      await page.screenshot({ path: path.join(work, `writing-marks-${width}-${scheme}.png`), timeout: 60e3 });

      const good = card.locator('.step-keys button[aria-label="Good writing"]');
      const bad = card.locator('.step-keys button[aria-label="Hard to understand"]');
      check(`${at}: the card shows Good writing as an icon`, await shows(good), await describe(good));
      check(`${at}: the card shows Hard to understand as an icon`, await shows(bad), await describe(bad));
      // motion.js moves a title into data-tip, which the page's own tooltip shows.
      const tip = async (button) => (await button.getAttribute("data-tip")) || (await button.getAttribute("title")) || "";
      check(`${at}: their tooltips say what a press keeps`,
        /^Good writing(\nPress again to clear the mark)?$/.test(await tip(good)) && /writing to avoid|Press again to clear/.test(await tip(bad)),
        `${await tip(good)} / ${await tip(bad)}`);
      // Good writing is drawn in the theme's green, Hard to understand in its red. The icons and the theme's colours
      // are read in one pass, retried, since a redraw of the card replaces its icons.
      const paints = () => page.evaluate((id) => {
        const card = document.querySelector(`#next [data-step="${id}"]`);
        const drawn = (label) => card && card.querySelector(`.step-keys button[aria-label="${label}"] svg`);
        const theme = (name) => {
          const probe = document.createElement("span");
          probe.style.color = `var(${name})`;
          document.body.append(probe);
          const colour = getComputedStyle(probe).color;
          probe.remove();
          return colour;
        };
        const [good, bad] = [drawn("Good writing"), drawn("Hard to understand")];
        return { good: good && getComputedStyle(good).color, bad: bad && getComputedStyle(bad).color, ok: theme("--ok"), fail: theme("--fail") };
      }, stepId);
      let painted = await paints();
      for (let tries = 0; tries < 30 && !(painted.good === painted.ok && painted.bad === painted.fail); tries++) {
        await sleep(500);
        painted = await paints();
      }
      check(`${at}: Good writing is green and Hard to understand red`,
        painted.good === painted.ok && painted.bad === painted.fail, JSON.stringify(painted));

      const more = card.locator("details.more").first();
      await more.locator("summary").click();
      const menuText = await more.innerText();
      check(`${at}: the More menu no longer lists them`, !/good writing|hard to understand/i.test(menuText), menuText);
      await more.locator("summary").click();

      if (width === 390 || width === 1280) await pressChecks(page, at, card, stepId, user, check, work);
      else {
        // Each width leaves the step marked Good writing, where the press checks start.
        if ((await user("GET", "/api/state")).queue.find((step) => step.id === stepId).writing_verdict !== "bad") {
          await bad.click();
          await card.locator('.step-keys button[aria-label="Hard to understand"][aria-pressed="true"]:not(.writing-pending)').waitFor();
        }
        await good.click();
        await card.locator('.step-keys button[aria-label="Good writing"][aria-pressed="true"]:not(.writing-pending)').waitFor();
        const kept = (await user("GET", "/api/writing")).filter((example) => example.step_id === stepId && example.kind === "step");
        check(`${at}: a press on each keeps one example of the step, with the last verdict`,
          kept.length === 1 && kept[0].verdict === "good", JSON.stringify(kept.map((example) => example.verdict)));
      }
      check(`${at}: every key of Next up's action row stays inside the card`, ...await inside(card));
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${at}: the page does not scroll sideways`, sideways <= 0, `${sideways} px`);
      check(`${at}: no page errors`, errors.length === 0, errors.join("; "));
      await context.close();
    }
    // The step with three long answers as Next up: the short one is snoozed.
    await user("POST", `/api/steps/${stepId}/snooze`, { until: "2099-01-01T08:00:00Z" });
    for (const [width, height] of [[320, 740], [390, 844], [641, 900], [1001, 900], [1280, 900]]) {
      const context = await browser.newContext({ viewport: { width, height } });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      // Each action waits for the page to settle after it, which takes minutes on a busy devbox.
      page.setDefaultTimeout(180e3);
      await page.goto(`${info.origin}/classic`);
      const card = page.locator(`#next [data-step="${longStep}"]`).first();
      await card.locator(".writing-keys").waitFor({ timeout: 60e3 });
      await page.screenshot({ path: path.join(work, `writing-marks-long-${width}.png`), timeout: 60e3 });
      check(`${width} px: with three long answers every key stays inside the card`, ...await inside(card));
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${width} px: with three long answers the page does not scroll sideways`, sideways <= 0, `${sideways} px`);
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok).length;
  console.error(`${results.length - failed} passed, ${failed} failed; screenshots in ${work}`);
  if (failed) process.exitCode = 1;
}

// The press as feedback 358 asks for it, with Cockpit's answer to the press held back until the pressed look is checked.
async function pressChecks(page, at, card, stepId, user, check, work) {
  const key = (label) => card.locator(`.step-keys button[aria-label="${label}"]`);
  const [good, bad] = [key("Good writing"), key("Hard to understand")];
  const look = (button) => button.evaluate((el) => ({
    pressed: el.getAttribute("aria-pressed"), pending: el.classList.contains("writing-pending"), background: getComputedStyle(el).backgroundColor,
  }));
  const kept = async () => (await user("GET", "/api/writing")).filter((example) => example.step_id === stepId && example.kind === "step");
  // While `holding`, each POST to /api/writing waits in `held` until the test lets it through; when `refuse` is set,
  // it is refused. A try the page gives up on after 30 s is sent again (CODE-5) and waits again. `letThrough` sends
  // on the ones held and keeps holding; `releaseHeld` sends them on and stops holding, so a late try goes straight on.
  let posts = 0;
  const held = [];
  let holding = false;
  let refuse = false;
  await page.route("**/api/writing", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    if (refuse) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "test refusal" }) });
    if (holding) await new Promise((resolve) => { held.push({ verdict: JSON.parse(route.request().postData()).verdict, resolve }); });
    return route.continue().catch(() => {});
  });
  const letThrough = () => { for (const request of held.splice(0)) request.resolve(); };
  const releaseHeld = () => { holding = false; letThrough(); };
  const heldVerdicts = () => [...new Set(held.map((request) => request.verdict))];
  // A refresh after a press can take a minute on a busy devbox.
  const until = async (test, ms = 120e3) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return true;
    return false;
  };
  // The step holds Good writing (or no verdict, on the first width): press Hard to understand first, then Good writing.
  const start = (await kept()).map((example) => example.verdict);
  holding = true;
  await bad.click();
  const pending = await until(async () => { const shown = await look(bad); return shown.pressed === "true" && shown.pending; }, 3e3);
  check(`${at}: Hard to understand shows pressed at once, before Cockpit answers`, pending, JSON.stringify(await look(bad)));
  await card.screenshot({ path: path.join(work, `press-pending-${at.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  await until(async () => held.length > 0);
  releaseHeld();
  const settled = await until(async () => { const shown = await look(bad); return shown.pressed === "true" && !shown.pending; });
  const settledLook = await look(bad);
  check(`${at}: it settles once Cockpit kept it, tinted`, settled && settledLook.background !== "rgba(0, 0, 0, 0)", JSON.stringify(settledLook));
  await card.screenshot({ path: path.join(work, `press-settled-${at.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  check(`${at}: Good writing stays up`, (await look(good)).pressed === "false", JSON.stringify(await look(good)));
  // The settled key is the confirmation (feedback 366): no notice.
  const notice = await page.locator("#toast").evaluate((el) => (el.hidden ? "" : el.innerText));
  check(`${at}: a kept mark shows no notice`, !/Saved as/.test(notice), notice);

  holding = true;
  await good.click();
  const swapped = await until(async () => (await look(good)).pressed === "true" && (await look(bad)).pressed === "false", 3e3);
  check(`${at}: Good writing replaces it on the card at once`, swapped, `${JSON.stringify(await look(good))} ${JSON.stringify(await look(bad))}`);
  await until(async () => held.length > 0);
  releaseHeld();
  await until(async () => !(await look(good)).pending, 120e3);
  const after = (await kept()).map((example) => example.verdict);
  check(`${at}: Cockpit keeps one example of the step's text, with the last verdict`,
    after.length === 1 && after[0] === "good", `before ${JSON.stringify(start)}, after ${JSON.stringify(after)}`);

  // Hard to understand, then Good writing before Cockpit answered the first: both show at once, and Good writing,
  // sent once the first has its answer, is the one kept.
  holding = true;
  await bad.click();
  await until(async () => held.length > 0);
  await good.click();
  const shownLast = await until(async () => (await look(good)).pressed === "true" && (await look(bad)).pressed === "false", 3e3);
  // Good writing waits in the page until Cockpit answered Hard to understand.
  await sleep(1000);
  const waited = JSON.stringify(heldVerdicts()) === JSON.stringify(["bad"]);
  letThrough();
  await until(async () => heldVerdicts().includes("good"));
  releaseHeld();
  await until(async () => !(await look(good)).pending, 120e3);
  const last = (await kept()).map((example) => example.verdict);
  check(`${at}: the other key pressed while the first is on its way shows at once and is kept`,
    shownLast && waited && last.length === 1 && last[0] === "good", `shown ${shownLast}, waited ${waited}, kept ${JSON.stringify(last)}`);

  // Pressing the pressed key again clears the mark (feedback 366); a press after that marks the step again.
  const tip = (await good.getAttribute("data-tip")) || (await good.getAttribute("title"));
  check(`${at}: the pressed key's tooltip says a press clears it`, /Press again to clear/.test(tip), tip);
  await good.click();
  const cleared = await until(async () => (await look(good)).pressed === "false" && (await look(bad)).pressed === "false", 3e3);
  const gone = await until(async () => (await kept()).length === 0);
  check(`${at}: pressing the pressed key again clears the mark`, cleared && gone, `${JSON.stringify(await look(good))}, kept ${JSON.stringify(await kept())}`);
  await good.click();
  await until(async () => (await look(good)).pressed === "true" && !(await look(good)).pending, 120e3);

  refuse = true;
  // The error shows for a few seconds: watch for it from the press.
  const errorShown = page.getByText("Not saved as hard to understand").first().waitFor({ timeout: 60e3 }).then(() => true, () => false);
  await bad.click();
  const backUp = await until(async () => (await look(bad)).pressed === "false" && (await look(good)).pressed === "true");
  const error = await errorShown;
  check(`${at}: a refused press comes back up with an error, and the kept verdict shows again`, backUp && error,
    `${JSON.stringify(await look(bad))}, error shown: ${error}`);
  refuse = false;
  await page.unroute("**/api/writing");

  await page.reload();
  await card.waitFor({ timeout: 60e3 });
  const reloaded = await until(async () => (await look(good)).pressed === "true" && !(await look(good)).pending);
  check(`${at}: after a reload the kept verdict shows pressed`, reloaded, JSON.stringify(await look(good)));
}

// Visible, and inside every ancestor that clips, within 15 s: the card's entrance can clip it for a moment.
async function shows(target) {
  for (const end = Date.now() + 15e3; Date.now() < end; await sleep(200)) {
    if (await showsNow(target)) return true;
  }
  return false;
}

async function showsNow(target) {
  if (await target.count() !== 1) return false;
  return target.evaluate((el) => {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const own = el.getBoundingClientRect();
    for (let at = el.parentElement; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const box = at.getBoundingClientRect();
      if (own.left < box.left - 0.5 || own.right > box.right + 0.5 || own.top < box.top - 0.5 || own.bottom > box.bottom + 0.5) return false;
    }
    return true;
  });
}

// [ok, detail]: every key in the card's action row lies inside the card, left to right.
async function inside(card) {
  const outside = await card.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const keys = [...el.querySelectorAll(".actions .button, .actions summary")]
      .filter((key) => key.checkVisibility())
      .map((key) => ({ name: key.getAttribute("aria-label") || key.textContent.trim(), r: key.getBoundingClientRect() }));
    const out = keys
      .filter(({ r }) => r.left < box.left - 0.5 || r.right > box.right + 0.5)
      .map(({ name, r }) => `${name} at ${Math.round(r.left)}–${Math.round(r.right)} in ${Math.round(box.left)}–${Math.round(box.right)}`);
    // Joined keys share a 1 px frame, so an overlap counts from 2 px.
    const over = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5;
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (over(keys[i].r, keys[j].r)) out.push(`${keys[i].name} overlaps ${keys[j].name}`);
      }
    }
    return out;
  });
  return [outside.length === 0, outside.join("; ")];
}

async function describe(target) {
  if (await target.count() === 0) return "no button";
  return target.first().evaluate((el) => {
    const own = el.getBoundingClientRect();
    let clip = null;
    for (let at = el.parentElement; at && !clip; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const box = at.getBoundingClientRect();
      if (own.left < box.left - 0.5 || own.right > box.right + 0.5 || own.top < box.top - 0.5 || own.bottom > box.bottom + 0.5) {
        clip = { cls: at.className, box };
      }
    }
    return JSON.stringify({ box: own, seen: el.checkVisibility(), clip });
  });
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// The harness's cookie file, once it is written and the server answers.
async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  // Copying and migrating the live database takes minutes on a busy devbox.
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
