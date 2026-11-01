// Signing a signed-out Claude account in again from the page (SPEC UI-37, UI-40), at 1280 px in the light look and
// 390 px in the dark: the banner at the top says the work account is signed out and what that does to its sessions;
// "Sign in to work" opens Claude's page in a new tab and a sign-in dialog over the page (SPEC UI-53) whose code field
// has the focus, and has it again when the user comes back to the tab; a wrong code is refused with what Claude said
// and the dialog closes; the right one signs the account in, says so, and the banner goes. At 1280 px the gcloud
// light opens the same dialog for gcloud's code. Nothing is wider than the window.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what it needs),
// whose `claude` is tests/fake_claude.py, empties the work account's sign-in the way Claude Code does, and drives a
// headless Chromium. Prints one line per check, saves the banner at each width as claude-sign-in-<width>.png in the
// work folder, the dialog as claude-code-<width>.png and gcloud-code-1280.png, and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/claude_sign_in.cjs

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
// tests/fake_claude.py's code that signs in.
const GOOD_CODE = "good-code#state";
// tests/fake_gcloud.py's code that signs in.
const GCLOUD_CODE = "4/0good-code";
const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(ok, words) {
  console.log(`${ok ? "ok  " : "FAIL"} ${words}`);
  if (!ok) failures += 1;
}

// What Claude Code leaves when it fails to renew an account's access for good: blank tokens, the old expiry.
function signOut(work) {
  const oauth = { accessToken: "", refreshToken: "", expiresAt: 0, refreshTokenExpiresAt: Date.now() + 25 * 86400e3 };
  fs.writeFileSync(path.join(work, "accounts", "work", ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }));
}

async function main() {
  const work = workFolder("cockpit-claude-sign-in-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  try {
    const info = await harnessUp(work, server);
    for (const [width, scheme] of [[1280, "light"], [390, "dark"]]) {
      signOut(work);
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      // Claude's page is not loaded for real: the new tab gets an empty answer.
      await context.route("https://claude.com/**", (route) => route.fulfill({ body: "Claude's page" }));
      context.setDefaultTimeout(90e3);
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${info.origin}/classic`, { waitUntil: "networkidle" });
      const at = `${width} px ${scheme}`;
      const banner = page.locator("#banner .warn-card").first();
      await page.waitForSelector("#banner .warn-card.fail", { timeout: 90e3 });
      // The copy of the live database may hold the inactivity question, which opens over the page: Return answers it.
      // The page asks it on a one-second timer, so the check waits past a few of its rounds.
      const idle = page.locator("dialog#idle[open]");
      await page.waitForTimeout(3000);
      if (await idle.count()) {
        await idle.locator("button", { hasText: "Return" }).click();
        await page.waitForSelector("dialog#idle:not([open])", { state: "attached" });
      }
      const words = await banner.textContent();
      check(words.startsWith("The work Claude account is signed out: its sessions answer \"Login expired\""), `${at}: the top banner says the work account is signed out (${words})`);
      check(words.includes("new sessions go to the other account"), `${at}: it says where new sessions go`);
      await page.locator("#banner").screenshot({ path: path.join(work, `claude-sign-in-${width}.png`) });
      const [tab] = await Promise.all([context.waitForEvent("page"), banner.locator("button", { hasText: "Sign in to work" }).click()]);
      await page.waitForSelector('[data-key="claude-code"]', { timeout: 90e3 });
      await tab.waitForLoadState();
      check(tab.url().startsWith("https://claude.com/cai/oauth/authorize"), `${at}: the new tab opens Claude's page (${tab.url()})`);
      check(await page.evaluate(() => document.querySelector("#sign-in-dialog").matches(":modal")), `${at}: the code is asked in a modal dialog`);
      check(await codeFocused(page, "claude-code"), `${at}: the code field has the focus`);
      await page.evaluate(() => { document.activeElement.blur(); window.dispatchEvent(new Event("focus")); });
      check(await codeFocused(page, "claude-code"), `${at}: back on Cockpit's tab, the code field has the focus again`);
      await page.waitForTimeout(6000);
      check(await codeFocused(page, "claude-code"), `${at}: the page's refreshes leave the focus in the code field`);
      await page.screenshot({ path: path.join(work, `claude-code-${width}.png`) });
      let wide = await overflow(page);
      check(wide.px <= 0, `${at}: with the code box, nothing wider than the window (${wide.px} px over${wide.by})`);
      await page.fill('[data-key="claude-code"]', "wrong-code");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((el) => el.textContent.includes("did not sign")), null, { timeout: 90e3 }).catch(() => {});
      const refusal = await page.evaluate(() => [...document.querySelectorAll(".toast")].map((el) => el.textContent).find((words) => words.includes("did not sign")) || "no refusal shown");
      check(refusal.includes("Request failed with status code 400"), `${at}: a wrong code says what Claude said (${refusal})`);
      await page.waitForFunction(() => !document.querySelector('[data-key="claude-code"]')).then(
        () => check(true, `${at}: after a refusal the next try starts over`),
        () => check(false, `${at}: after a refusal the next try starts over`),
      );
      await tab.close();
      const [again] = await Promise.all([context.waitForEvent("page"), page.locator("#banner button", { hasText: "Sign in to work" }).click()]);
      await page.waitForSelector('[data-key="claude-code"]', { timeout: 90e3 });
      await again.close();
      await page.fill('[data-key="claude-code"]', GOOD_CODE);
      await page.locator("#sign-in-dialog button", { hasText: /^Sign in$/ }).click();
      await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((el) => el.textContent.startsWith("Signed in to the work account")), null, { timeout: 90e3 });
      check(true, `${at}: the right code signs the account in and says so`);
      await page.waitForFunction(() => !document.querySelector("#banner").textContent.includes("Claude account is signed out"), null, { timeout: 90e3 }).then(
        () => check(true, `${at}: the banner goes once the account is signed in`),
        () => check(false, `${at}: the banner goes once the account is signed in`),
      );
      wide = await overflow(page);
      check(wide.px <= 0, `${at}: nothing wider than the window (${wide.px} px over${wide.by})`);
      if (width === 1280) await gcloudSignIn(page, context, at, work);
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

async function codeFocused(page, key) {
  return page.evaluate((key) => document.activeElement && document.activeElement.dataset.key === key, key);
}

// The gcloud light opens Google's page and the same dialog; Escape closes it, and the right code signs in.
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

async function gcloudSignIn(page, context, at, work) {
  await context.route("https://accounts.google.com/**", (route) => route.fulfill({ body: "Google's page" }));
  const open = () => Promise.all([context.waitForEvent("page"), page.locator(".gcloud-chip").click()]);
  let [tab] = await open();
  await page.waitForSelector('[data-key="gcloud-code"]', { timeout: 90e3 });
  await tab.close();
  check(await page.evaluate(() => document.querySelector("#sign-in-dialog").matches(":modal")), `${at}: the gcloud light asks for the code in the same dialog`);
  check(await codeFocused(page, "gcloud-code"), `${at}: gcloud's code field has the focus`);
  await page.screenshot({ path: path.join(work, "gcloud-code-1280.png") });
  await page.keyboard.press("Escape");
  // The dialog empties on its close event, which comes a moment after Escape.
  await page.waitForFunction(() => !document.querySelector("#sign-in-dialog").open && !document.querySelector('[data-key="gcloud-code"]'), null, { timeout: 5e3 }).then(
    () => check(true, `${at}: Escape closes the dialog`),
    () => check(false, `${at}: Escape closes the dialog`),
  );
  [tab] = await open();
  await page.waitForSelector('[data-key="gcloud-code"]', { timeout: 90e3 });
  await tab.close();
  await page.keyboard.type(GCLOUD_CODE);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((el) => el.textContent.startsWith("Signed in to gcloud")), null, { timeout: 90e3 }).then(
    () => check(true, `${at}: typing gcloud's code straight away and pressing Enter signs in`),
    () => check(false, `${at}: typing gcloud's code straight away and pressing Enter signs in`),
  );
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
