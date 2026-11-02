// Signing gcloud in again on the main page (SPEC UI-17, UI-52, UI-53), at 1280 px in the light look and 390 px in the
// dark. With gcloud signed out for 32 minutes, its warning on the card says so in those words, not as a clock time.
// "Sign in to gcloud" opens Google's page in a new tab, and the warning card itself takes the code, with no dialog
// over the page: the code field has the focus, has it again when the user comes back to the tab, and keeps it and the
// typed code through the page's refreshes. A wrong code is refused and the form goes; the right one signs in, says so,
// and the warning goes. Pressing the gcloud light while gcloud still works puts the same form on the card, and Cancel
// or Escape takes it away. Nothing is wider than the window.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs),
// whose gcloud is tests/fake_gcloud.py, writes the signed-out check into the copy, and drives a headless Chromium.
// Prints one line per check, saves the card at each width as gcloud-code-<width>.png in the work folder, and exits 1
// when one failed.
//
// Usage, from the checkout: node tests/browser/gcloud_sign_in.cjs

"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
// tests/fake_gcloud.py's code that signs in.
const GOOD_CODE = "4/0good-code";
const FIELD = "sign-in:gcloud";
const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(ok, words) {
  console.log(`${ok ? "ok  " : "FAIL"} ${words}`);
  if (!ok) failures += 1;
}

// The check Cockpit records when gcloud cannot refresh its token (gcloud.record_check), 32 minutes ago, in the copy.
function signOut(work) {
  const since = new Date(Date.now() - 32 * 60e3 - 20e3).toISOString().replace(/\.\d+Z$/, "Z");
  const record = { ok: false, error: "Reauthentication failed.", checked_at: since, since, signed_in_at: null };
  execFileSync(PYTHON, ["-c", [
    "import json, sqlite3, sys",
    "conn = sqlite3.connect(sys.argv[1])",
    "conn.execute(\"INSERT INTO kv(key, value) VALUES ('gcloud', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value\", (sys.argv[2],))",
    "conn.commit()",
  ].join("\n"), path.join(work, "cockpit.db"), JSON.stringify(record)]);
  fs.writeFileSync(path.join(work, "gcloud-state"), "lapsed");
}

async function main() {
  const work = workFolder("cockpit-gcloud-sign-in-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  try {
    const info = await harnessUp(work, server);
    for (const [width, scheme] of [[1280, "light"], [390, "dark"]]) {
      signOut(work);
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      // Google's page is not loaded for real: the new tab gets an empty answer.
      await context.route("https://accounts.google.com/**", (route) => route.fulfill({ body: "Google's page" }));
      context.setDefaultTimeout(90e3);
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(info.origin, { waitUntil: "networkidle" });
      const at = `${width} px ${scheme}`;
      await page.waitForFunction(() => typeof openWarning === "function" && document.querySelector('[data-warning="gcloud"]'), null, { timeout: 90e3 });
      // The copy of the live database may hold the inactivity question, which opens over the page: Return answers it.
      const idle = page.locator("dialog#idle[open]");
      await page.waitForTimeout(3000);
      if (await idle.count()) {
        await idle.locator("button", { hasText: "Return" }).click();
        await page.waitForSelector("dialog#idle:not([open])", { state: "attached" });
      }
      await page.evaluate(() => openWarning("gcloud"));
      const card = page.locator('#next .warn-step[data-warning="gcloud"]');
      await card.waitFor();
      const title = (await card.locator("h1").textContent()).trim();
      check(title === "gcloud has been signed out for 32m.", `${at}: the card says how long gcloud has been signed out (${title})`);
      const [tab] = await Promise.all([context.waitForEvent("page"), card.locator("button", { hasText: "Sign in to gcloud" }).click()]);
      await page.waitForSelector(`#next [data-key="${FIELD}"]`, { timeout: 90e3 });
      await tab.waitForLoadState();
      check(tab.url().startsWith("https://accounts.google.com/"), `${at}: the new tab opens Google's page (${tab.url()})`);
      check(await page.evaluate(() => !document.querySelector("dialog[open]")), `${at}: the warning card asks for the code, with no dialog over the page`);
      check(await codeFocused(page), `${at}: the code field has the focus`);
      await page.evaluate(() => { document.activeElement.blur(); window.dispatchEvent(new Event("focus")); });
      check(await codeFocused(page), `${at}: back on Cockpit's tab, the code field has the focus again`);
      await page.keyboard.type("4/0half");
      await page.waitForTimeout(6000);
      check(await codeFocused(page), `${at}: the page's refreshes leave the focus in the code field`);
      check(await page.inputValue(`[data-key="${FIELD}"]`) === "4/0half", `${at}: and keep what was typed`);
      const picked = await page.evaluate(() => Pick.words(document.querySelector(".sign-in-code")));
      check(!picked.includes("4/0half"), `${at}: the feedback picker leaves the code out of the field's words (CODEX-185: ${picked})`);
      await card.screenshot({ path: path.join(work, `gcloud-code-${width}.png`) });
      let wide = await overflow(page);
      check(wide.px <= 0, `${at}: with the code box, nothing wider than the window (${wide.px} px over${wide.by})`);
      await page.fill(`[data-key="${FIELD}"]`, "wrong-code");
      await page.keyboard.press("Enter");
      const refusal = await page.waitForFunction(() => [...document.querySelectorAll(".toast")].map((el) => el.textContent).find((words) => words.includes("did not sign in")),
        null, { timeout: 90e3 }).then((handle) => handle.jsonValue(), () => "no refusal shown");
      check(/invalid_grant|Malformed auth code/.test(refusal), `${at}: a wrong code says what gcloud said (${refusal})`);
      await page.waitForFunction((field) => !document.querySelector(`[data-key="${field}"]`), FIELD).then(
        () => check(true, `${at}: after a refusal the next try starts over`),
        () => check(false, `${at}: after a refusal the next try starts over`),
      );
      await tab.close();
      const [again] = await Promise.all([context.waitForEvent("page"), page.locator('#next .warn-step[data-warning="gcloud"] button', { hasText: "Sign in to gcloud" }).click()]);
      await page.waitForSelector(`[data-key="${FIELD}"]`, { timeout: 90e3 });
      await again.close();
      await page.keyboard.type(GOOD_CODE);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((el) => el.textContent.startsWith("Signed in to gcloud")), null, { timeout: 90e3 }).then(
        () => check(true, `${at}: typing the right code and pressing Enter signs in and says so`),
        () => check(false, `${at}: typing the right code and pressing Enter signs in and says so`),
      );
      await page.waitForFunction(() => !document.querySelector('[data-warning="gcloud"]'), null, { timeout: 90e3 }).then(
        () => check(true, `${at}: the warning goes once gcloud is signed in`),
        () => check(false, `${at}: the warning goes once gcloud is signed in`),
      );
      if (width === 1280) {
        // The light while gcloud works: a new sign-in on the card, which Cancel takes away.
        const [renew] = await Promise.all([context.waitForEvent("page"), page.locator(".gcloud-chip").first().click()]);
        await page.waitForSelector(`#next [data-key="${FIELD}"]`, { timeout: 90e3 });
        await renew.close();
        const renewTitle = (await page.locator('#next .warn-step[data-warning="gcloud"] h1').textContent()).trim();
        check(renewTitle === "Sign in to gcloud again", `${at}: the gcloud light puts the sign-in on the card (${renewTitle})`);
        check(await codeFocused(page), `${at}: its code field has the focus`);
        await page.keyboard.type("4/0x");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector('[data-warning="gcloud"]'), null, { timeout: 5e3 }).then(
          () => check(true, `${at}: Escape on the Sign in key takes the sign-in away`),
          () => check(false, `${at}: Escape on the Sign in key takes the sign-in away`),
        );
        const [renewAgain] = await Promise.all([context.waitForEvent("page"), page.locator(".gcloud-chip").first().click()]);
        await page.waitForSelector(`#next [data-key="${FIELD}"]`, { timeout: 90e3 });
        await renewAgain.close();
        await page.locator("#next .sign-in-form button", { hasText: "Cancel" }).click();
        await page.waitForFunction(() => !document.querySelector('[data-warning="gcloud"]'), null, { timeout: 5e3 }).then(
          () => check(true, `${at}: Cancel takes the sign-in away`),
          () => check(false, `${at}: Cancel takes the sign-in away`),
        );
      }
      wide = await overflow(page);
      check(wide.px <= 0, `${at}: nothing wider than the window (${wide.px} px over${wide.by})`);
      check(errors.length === 0, `${at}: no page errors ${errors.join("; ")}`);
      await context.close();
    }
  } finally {
    await browser.close();
    server.kill();
  }
  console.error(`${failures} failed; work dir ${work}`);
  process.exitCode = failures ? 1 : 0;
}

async function codeFocused(page) {
  return page.evaluate((field) => document.activeElement && document.activeElement.dataset.key === field, FIELD);
}

// How far the page reaches past the window's right edge, and the innermost element that reaches furthest.
async function overflow(page) {
  return page.evaluate(() => {
    const px = document.documentElement.scrollWidth - window.innerWidth;
    if (px <= 0) return { px, by: "" };
    let worst = null;
    for (const el of document.body.querySelectorAll("*")) {
      const right = el.getBoundingClientRect().right;
      if (right > window.innerWidth && (!worst || right >= worst.right)) worst = { el, right };
    }
    const el = worst && worst.el;
    return { px, by: el ? `, by ${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${[...el.classList].join(".")}` : "" };
  });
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
