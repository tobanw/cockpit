// The Settings page (SPEC CONTROL-35), with its schedule and the weekly digest on (extra-setup.toml in the work
// folder). It checks:
// - the logo menu on the main page holds one Settings entry and no settings of its own (no Vim editing or Time
//   zone), and a click on it opens the page in the layer over the main page;
// - Dark there turns the framed page and the main page around it dark at once, and System puts both back;
// - the send key and Vim editing are kept in this browser, and Enter sends a reply only once the send key says so;
// - the time zone shows Cockpit's zone;
// - Model defaults and Briefing start collapsed and open on a click;
// - a model pick is what Cockpit holds, and leaves the briefing's Automatic as it was;
// - the page shows the briefing's hour and the digest's day and hour at their defaults;
// - two changes made while the first save is slow end on the second: the page and Cockpit both hold it, and the page
//   says Saved;
// - No digest turns the digest's hour off, and Cockpit holds no digest day;
// - a refused save puts back what Cockpit holds and says why;
// - no page errors and no Content Security Policy errors.
//
// Starts serve_preview.py (this checkout's Cockpit on a synthetic database; README.md says what it needs) and drives
// headless Chromium at desktop width in light and phone width. Prints one line per check, saves screenshots in
// SHOTS_DIR (default: a temporary directory) and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/settings.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

const PLAYWRIGHT = process.env.PLAYWRIGHT_MODULE || "playwright";
const CHROMIUM = process.env.BROWSER_EXECUTABLE || undefined;
const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
const SHOTS = process.env.SHOTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-settings-shots-"));

const { chromium } = require(PLAYWRIGHT);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Opens a collapsed section of the page.
const unfold = (scope, title) => scope.locator("details.settings-fold > summary", { hasText: title }).click();

async function main() {
  const work = workFolder("cockpit-settings-");
  fs.writeFileSync(path.join(work, "extra-setup.toml"), 'features = ["weekly_digest", "settings_page"]\n');
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "ignore", "inherit"] });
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
    const host = new URL(info.origin).hostname;
    const errors = [];
    const open = async (width, height) => {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: "light" });
      await context.addCookies([{ name: info.name, value: info.value, domain: host, path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && /Content Security Policy/.test(message.text())) errors.push(message.text());
      });
      return page;
    };

    // The entry in the logo menu, and the page over the main page.
    const main = await open(1280, 800);
    await main.goto(`${info.origin}/`);
    await main.locator(".brand-menu summary").click();
    const entries = await main.locator('.brand-menu .menu-list a[href="/settings"]').count();
    const order = await main.locator(".brand-menu .menu-list > *").evaluateAll((items) => items.map((item) => item.textContent.trim()));
    check("the logo menu holds one Settings entry and no settings of its own", entries === 1
      && order.indexOf("Settings") + 1 === order.findIndex((text) => /Sign out/.test(text))
      && !order.some((text) => /Vim|Time zone/.test(text)), JSON.stringify(order));
    await main.screenshot({ path: path.join(SHOTS, "settings-menu.png") });
    await main.locator('.brand-menu .menu-list a[href="/settings"]').click();
    const frame = main.locator(".center-layer iframe");
    await frame.waitFor({ timeout: 10e3 });
    const framed = main.frameLocator(".center-layer iframe");
    await framed.locator('select[aria-label="Theme"]').waitFor({ timeout: 10e3 });
    check("the entry opens the page in the layer over the main page", new URL(main.url()).pathname === "/"
      && /\/settings/.test(await frame.getAttribute("src")), main.url());

    const tracking = framed.getByRole("switch", { name: "Time tracking" });
    const timeLink = main.locator('.brand-menu a[href="#time"]');
    for (const enabled of [false, true]) {
      await tracking.setChecked(enabled);
      await timeLink.waitFor({ state: enabled ? "attached" : "detached", timeout: 10000 });
      check("time tracking follows Settings across the frame: " + enabled,
        (await user("GET", "/api/settings")).time_tracking === enabled, enabled);
    }

    // The look: Dark turns the framed page and the main page around it dark, System puts both back.
    const looks = async () => [
      await main.evaluate(() => [document.documentElement.dataset.theme || "", getComputedStyle(document.body).backgroundColor]),
      await framed.locator("html").evaluate((root) => root.dataset.theme || ""),
    ];
    const light = await looks();
    await framed.locator('select[aria-label="Theme"]').selectOption("dark");
    await main.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 5e3 });
    const dark = await looks();
    check("Dark turns the page and the main page dark at once", dark[0][0] === "dark" && dark[1] === "dark"
      && dark[0][1] !== light[0][1], JSON.stringify({ light, dark }));
    await main.screenshot({ path: path.join(SHOTS, "settings-dark.png") });
    await framed.locator('select[aria-label="Theme"]').selectOption("system");
    await main.waitForFunction(() => !document.documentElement.dataset.theme, null, { timeout: 5e3 });
    check("System follows the device again", JSON.stringify(await looks()) === JSON.stringify(light), JSON.stringify(await looks()));
    // Priorities and inbox rules: Open shows their editor on the Cockpit page and closes the layer.
    await framed.locator(".settings-row", { hasText: "Priorities and inbox rules" }).locator("button", { hasText: "Open" }).click();
    await main.locator("#settings-view .settings-card").waitFor({ timeout: 10e3 });
    await main.locator(".center-layer iframe").waitFor({ state: "hidden", timeout: 10e3 }).catch(() => {});
    check("Open shows the priorities and inbox editor and closes the layer", await main.locator("#settings-view .settings-card").isVisible()
      && !(await main.locator(".center-layer iframe").isVisible().catch(() => false)), main.url());
    await main.reload();
    const painted = await main.evaluate(() => document.documentElement.dataset.theme || "");
    check("a reload keeps System", painted === "", painted);
    await main.close();

    // Model defaults: Automatic until picked; a provider starts on its first model; Automatic again clears it.
    const models = await open(1280, 900);
    await models.goto(`${info.origin}/settings`);
    const taskProvider = models.locator('select[aria-label="New tasks provider"]');
    const taskModel = models.locator('select[aria-label="New tasks model"]');
    const taskEffort = models.locator('select[aria-label="New tasks effort"]');
    await taskProvider.waitFor({ state: "attached" });
    const folds = await models.locator("details.settings-fold").evaluateAll((all) => all.map((each) => [each.querySelector("summary h2").textContent, each.open]));
    check("Model defaults and Briefing start collapsed",
      JSON.stringify(folds) === JSON.stringify([["Models", false], ["Model defaults", false], ["Briefing", false]]) && await taskProvider.isHidden(), JSON.stringify(folds));
    await models.screenshot({ path: path.join(SHOTS, "settings-collapsed.png"), fullPage: true });
    await unfold(models, "Models");
    const boxes = models.locator(".model-list").first().getByRole("checkbox");
    await boxes.first().uncheck();
    await models.reload();
    await unfold(models, "Models");
    check("hidden model survives reload", !(await boxes.first().isChecked()));
    for (let i = 1; i < await boxes.count() - 1; ++i) await boxes.nth(i).uncheck();
    check("last model stays available", await boxes.last().isDisabled());
    await unfold(models, "Model defaults");
    const briefingAuto = models.locator('select[aria-label="Briefing and digest provider"] option').first();
    const unpicked = await briefingAuto.textContent();
    check("each kind of session starts Automatic", await taskProvider.inputValue() === "" && await taskModel.isHidden(), await taskProvider.inputValue());
    await taskProvider.selectOption("claude");
    await models.waitForFunction(() => document.querySelector(".models-said")?.textContent === "Saved", null, { timeout: 10e3 });
    check("only checked models appear", await taskModel.locator("option").count() === 1);
    for (let i = 0; i < await boxes.count(); ++i) await boxes.nth(i).check();
    await taskModel.selectOption({ index: 0 });
    await models.waitForFunction(() => document.querySelector(".models-said")?.textContent === "Saved");
    const firstModel = await taskModel.inputValue();
    const options = await taskModel.locator("option").evaluateAll((all) => all.map((each) => each.value));
    // The model's save is held back, so the effort picked right after it has to wait its turn.
    let modelSaves = 0;
    await models.route("**/api/settings/models", async (route) => {
      if (++modelSaves === 1) await sleep(1000);
      await route.continue();
    });
    await taskModel.selectOption(options[options.length - 1]);
    // "Saved" can still be the model's save: wait for the effort's own answer.
    await Promise.all([
      models.waitForResponse((response) => response.request().method() === "PUT" && response.request().postDataJSON()?.effort === "low"),
      taskEffort.selectOption("low"),
    ]);
    // The held-back save has landed by now.
    await sleep(1500);
    const picked = (await user("GET", "/api/settings")).models.picks.task;
    check("a picked provider, model and effort are what Cockpit holds", firstModel === options[0]
      && JSON.stringify(picked) === JSON.stringify({ provider: "claude", model: options[options.length - 1], effort: "low" }), JSON.stringify(picked));
    const state = await user("GET", "/api/state");
    check("new tasks' pickers start on the default", state.session_options.claude.models[0].name === options[options.length - 1]
      && state.session_options.claude.effort === "low", JSON.stringify(state.session_options.claude.models[0]));
    const after = await briefingAuto.textContent();
    check("a New tasks pick leaves the briefing's Automatic as it was", /^Automatic · \S/.test(unpicked) && after === unpicked,
      `${unpicked} then ${after}`);
    await models.screenshot({ path: path.join(SHOTS, "settings-models.png"), fullPage: true });
    await taskProvider.selectOption("");
    await models.waitForFunction(() => document.querySelector(".models-said")?.textContent === "Saved", null, { timeout: 10e3 });
    check("Automatic clears the pick", (await user("GET", "/api/settings")).models.picks.task === null && await taskModel.isHidden(), "");

    // The briefing team: Save keeps the words.
    await unfold(models, "Briefing");
    const team = models.locator('textarea[aria-label="Briefing team"]');
    await team.fill("Alex: lists and sharing\nAna: reminders");
    await models.locator(".settings-wide button", { hasText: "Save" }).click();
    await models.waitForFunction(() => document.querySelector(".team-said")?.textContent === "Saved", null, { timeout: 10e3 });
    const teamKept = (await user("GET", "/api/settings")).team;
    check("Save keeps the briefing team", teamKept === "Alex: lists and sharing\nAna: reminders", JSON.stringify(teamKept));
    await models.close();

    // The send key and Vim editing, kept in this browser.
    const keys = await open(1280, 800);
    await keys.goto(`${info.origin}/settings`);
    await keys.locator('select[aria-label="Send key"]').selectOption("enter");
    await keys.locator('select[aria-label="Vim editing"]').selectOption("on");
    const kept = await keys.evaluate(() => [localStorage.getItem("cockpit.send"), localStorage.getItem("cockpit.vim")]);
    check("the send key and Vim editing are kept in this browser", JSON.stringify(kept) === JSON.stringify(["enter", "true"]), JSON.stringify(kept));
    const zone = await keys.locator('select[aria-label="Time zone"]').inputValue();
    check("the time zone shows Cockpit's zone", zone === (await user("GET", "/api/settings")).zone, zone);
    await keys.locator('select[aria-label="Vim editing"]').selectOption("off");
    const sends = await keys.evaluate(() => {
      const press = (init) => CockpitPrefs.sends(new KeyboardEvent("keydown", { key: "Enter", ...init }));
      const withEnter = [press({}), press({ shiftKey: true }), press({ metaKey: true })];
      CockpitPrefs.setSendKey("mod-enter");
      return [...withEnter, press({}), press({ ctrlKey: true })];
    });
    check("Enter sends only with Enter as the send key; Shift+Enter never does, Cmd/Ctrl+Enter always does",
      JSON.stringify(sends) === JSON.stringify([true, false, true, false, true]), JSON.stringify(sends));
    await keys.close();

    // The page at desktop width, its defaults, and two quick changes while the first save is slow.
    const page = await open(1280, 800);
    let puts = 0;
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() === "PUT" && ++puts === 1) await sleep(1500);
      await route.continue();
    });
    await page.goto(`${info.origin}/settings`);
    await unfold(page, "Briefing");
    const briefing = page.locator('select[aria-label="Morning briefing hour"]');
    const day = page.locator('select[aria-label="Weekly digest day"]');
    const hour = page.locator('select[aria-label="Weekly digest hour"]');
    await briefing.waitFor();
    const shown = [await briefing.inputValue(), await day.inputValue(), await hour.inputValue()];
    check("the page shows the default schedule", JSON.stringify(shown) === JSON.stringify(["7", "6", "8"]), JSON.stringify(shown));
    await briefing.selectOption("9");
    await sleep(200);
    await briefing.selectOption("10");
    const said = page.locator(".schedule-said");
    await page.waitForFunction(() => document.querySelector(".schedule-said")?.textContent === "Saved", null, { timeout: 10e3 });
    const held = (await user("GET", "/api/settings")).schedule;
    check("two quick changes end on the second, on the page and in Cockpit", await briefing.inputValue() === "10"
      && held.briefing_hour === 10 && puts === 2, `page ${await briefing.inputValue()}, Cockpit ${held.briefing_hour}, ${puts} saves`);

    await day.selectOption("");
    await page.waitForFunction(() => document.querySelector(".schedule-said")?.textContent === "Saved", null, { timeout: 10e3 });
    const off = (await user("GET", "/api/settings")).schedule;
    check("No digest turns the hour off and Cockpit holds no digest day", await hour.isDisabled() && off.digest_day === null, JSON.stringify(off));
    await day.selectOption("0");
    await hour.selectOption("9");
    await page.waitForFunction(() => document.querySelector(".schedule-said")?.textContent === "Saved", null, { timeout: 10e3 });

    // A refused save: the page goes back to what Cockpit holds and says why.
    await page.route("**/api/settings", (route) => route.request().method() === "PUT"
      ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ detail: "refused for the check" }) })
      : route.continue());
    await briefing.selectOption("11");
    await page.waitForFunction(() => /^Not saved/.test(document.querySelector(".schedule-said")?.textContent || ""), null, { timeout: 10e3 });
    check("a refused save puts back what Cockpit holds and says why", await briefing.inputValue() === "10"
      && /refused for the check/.test(await said.textContent()), `${await briefing.inputValue()} ${await said.textContent()}`);
    await page.unroute("**/api/settings");
    await page.reload();
    await unfold(page, "Briefing");
    await briefing.waitFor();
    await page.screenshot({ path: path.join(SHOTS, "settings-desktop-light.png") });
    await page.close();

    const phone = await open(390, 844);
    await phone.goto(`${info.origin}/settings`);
    await unfold(phone, "Model defaults");
    await unfold(phone, "Briefing");
    await phone.locator('select[aria-label="Morning briefing hour"]').waitFor();
    const wide = await phone.evaluate(() => document.documentElement.scrollWidth);
    check("the page fits a phone's width", wide <= 390, `${wide}px`);
    await phone.screenshot({ path: path.join(SHOTS, "settings-phone.png") });
    await phone.close();

    // A browser that saved the page's script under an earlier build: the service worker answers a saved name without
    // asking the server, so the page has to name this build's script.
    const stale = await open(1280, 800);
    await stale.goto(`${info.origin}/`);
    await stale.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30e3 });
    await stale.evaluate(() => caches.open("cockpit-static-v1").then((cache) => cache.put("/static/settings.js",
      new Response("document.getElementById('settings').textContent = 'an older copy';", { headers: { "Content-Type": "text/javascript" } }))));
    await stale.goto(`${info.origin}/settings`);
    await stale.waitForFunction(() => /an older copy/.test(document.getElementById("settings").textContent)
      || document.querySelector('select[aria-label="Theme"]'), null, { timeout: 10e3 });
    check("a script the browser saved under an earlier build is not what the page runs",
      await stale.locator('select[aria-label="Theme"]').count() === 1, await stale.locator("#settings").textContent());
    await stale.close();

    check("no page errors and no Content Security Policy errors", errors.length === 0, errors.join(" | "));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  console.error(`screenshots in ${SHOTS}`);
  if (results.some((result) => !result.ok)) process.exitCode = 1;
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const end = Date.now() + 120e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`serve_preview.py exited with ${server.exitCode}`);
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      const up = await fetch(`${info.origin}/healthz`).then((response) => response.ok, () => false);
      if (up) return info;
    }
    await sleep(200);
  }
  throw new Error("serve_preview.py did not come up within 120 s");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
