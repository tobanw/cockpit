// A retired Claude account on the page (SPEC UI-78), at 1280 px light and 390 px dark. The preview has account folders of its
// own, so the page gets the accounts, usage and warnings from the live `cockpit get --json` of an install that retires one:
// Inbox and the sidebar say nothing about it being signed out, and the Codex logins stay. Saves a screenshot of each width.
//
// Usage, from the checkout: node tests/browser/retired_account.cjs

"use strict";

const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const { startPreview } = require("./work.cjs");

const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const { chromium } = require(PLAYWRIGHT);

(async () => {
  const { work, info } = await startPreview("retired-account");
  const live = JSON.parse(execFileSync("cockpit", ["get", "--json"], { maxBuffer: 1 << 28 }));
  const failures = [];
  if (live.claude_sign_ins.length) failures.push("the live state still asks for a Claude sign-in");
  if (live.usage.accounts.length !== 1) failures.push(`${live.usage.accounts.length} Claude accounts in the live usage`);
  if (live.session_accounts.length !== 1) failures.push(`${live.session_accounts.length} accounts to start a session on`);
  if (live.usage.codex.length !== 2) failures.push(`${live.usage.codex.length} Codex logins in the live usage`);
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  for (const [width, height, scheme] of [[1280, 900, "light"], [390, 844, "dark"]]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
    await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
    await context.route("**/api/state*", async (route) => {
      // A poll under way when the context closes has nowhere to go.
      try {
        const response = await route.fetch();
        const state = await response.json();
        for (const key of ["claude_sign_ins", "codex_sign_ins", "session_accounts", "usage", "warnings"]) state[key] = live[key];
        await route.fulfill({ response, json: state });
      } catch (error) {
        if (!/closed/.test(error.message)) throw error;
      }
    });
    const page = await context.newPage();
    await page.goto(info.origin + "/", { waitUntil: "domcontentloaded" });
    // The list has drawn once Inbox shows; before that the page holds only placeholders.
    await page.waitForFunction(() => document.body.textContent.includes("Inbox"), null, { timeout: 90000 });
    await page.waitForTimeout(2000);
    // The warning's own words and the sidebar's: the copied database's items may well mention the account in their titles.
    const text = await page.evaluate(() => document.body.innerText);
    for (const words of ["Claude work is signed out", "work Claude account is signed out", "Login expired"]) {
      if (text.includes(words)) failures.push(`${width}px: the page still says "${words}"`);
    }
    const shot = path.join(work, `retired-${width}.png`);
    await page.screenshot({ path: shot, clip: { x: 0, y: 0, width: width === 1280 ? 280 : width, height } });
    console.log(shot);
    await context.close();
  }
  await browser.close();
  if (failures.length) throw new Error(failures.join("\n"));
  console.log("ok");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
