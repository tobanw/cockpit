// Errors on Cockpit's pages reach the server's error log (SPEC CODE-2), and a loop of errors stays cheap.
// Each page loads without an error. On the main page, an uncaught error and an unhandled rejection
// each reach the log; a loop of 500 throws of one error sends one report at once and the rest as one
// count a minute later; 40 different errors send at most 30 reports; Cockpit's refusals (a 409) stay
// off the log and its failures (a 500) go on it.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// A run takes about a minute and a half: the repeats of an error go a minute after the first report.
//
// Usage, from the checkout: node tests/browser/page_errors.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
// The harness's agent token (tests/conftest.py).
const TOKEN = "t".repeat(40);

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-errors-"));
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.error(`  ${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
  };
  try {
    const info = await harnessUp(work, server);
    const logged = async () => {
      const response = await fetch(`${info.origin}/api/page-errors?all=true`, { headers: { authorization: `Bearer ${TOKEN}` } });
      return response.json();
    };
    browser = await chromium.launch({ executablePath: CHROMIUM });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
    const page = await context.newPage();
    let reports = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/page-errors") && request.method() === "POST") reports.push(JSON.parse(request.postData()));
    });

    for (const url of ["/", "/spec", "/briefing", "/usage", "/skills"]) {
      await page.goto(`${info.origin}${url}`);
      await page.waitForLoadState("networkidle");
      await sleep(1500);
    }
    const onLoad = await logged();
    check("the pages load without an error", onLoad.total === 0 && reports.length === 0,
      JSON.stringify(onLoad.errors.map((error) => [error.page, error.place, error.message])));

    await page.goto(`${info.origin}/`);
    await page.waitForLoadState("networkidle");
    reports = [];
    await page.evaluate(() => {
      setTimeout(() => { throw new Error("probe: uncaught"); });
      Promise.reject(new Error("probe: rejected"));
    });
    await sleep(1000);
    let errors = (await logged()).errors;
    check("an uncaught error reaches the log",
      errors.some((error) => error.message === "probe: uncaught" && error.place.startsWith("uncaught in") && error.page === "/"),
      JSON.stringify(errors));
    check("an unhandled rejection reaches the log",
      errors.some((error) => error.message === "probe: rejected" && error.place === "unhandled rejection" && error.stack.includes("Error")),
      JSON.stringify(errors));

    reports = [];
    await page.evaluate(() => { for (let n = 0; n < 500; n += 1) logError("probe loop", new Error(`loop ${n}`)); });
    await sleep(1000);
    check("a loop of 500 errors sends one report at once", reports.length === 1 && reports[0].count === 1, JSON.stringify(reports));
    console.error("  waiting a minute for the loop's repeats");
    await sleep(62e3);
    const loop = (await logged()).errors.find((error) => error.place === "probe loop");
    check("the loop's 499 repeats arrive a minute later as one report", reports.length === 2 && loop && loop.count === 500,
      JSON.stringify({ count: loop && loop.count, reports: reports.length }));

    await page.evaluate(() => {
      const refusal = Object.assign(new Error("step 3 is done"), { status: 409 });
      logError("probe refusal", new Error("Not sent: the step was already done", { cause: refusal }));
      logError("probe failure", Object.assign(new Error("Cockpit answered 500"), { status: 500 }));
    });
    await sleep(1000);
    errors = (await logged()).errors;
    check("Cockpit's refusals stay off the log", !errors.some((error) => error.place === "probe refusal"), JSON.stringify(errors));
    check("Cockpit's failures go on it", errors.some((error) => error.place === "probe failure"), JSON.stringify(errors));

    // Five reports went this hour already: the uncaught error, the rejection, the loop's two and the failure.
    reports = [];
    await page.evaluate(() => { for (let n = 0; n < 40; n += 1) logError(`probe many ${String.fromCharCode(65 + n)}`, new Error("different")); });
    await sleep(1500);
    check("40 different errors send only what is left of 30 reports an hour", reports.length === 25, `${reports.length} reports`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok);
  console.error(`${results.length - failed.length} of ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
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
