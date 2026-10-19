// The Add box (SPEC UI-5, FEEDBACK-4; feedback 231). Checks, on the main page at five widths:
// - the Add box's edges line up with the main column's (the sidebar's column stays clear at desktop width);
// - in feedback mode, Wider from the box's text area moves out to the box, then the header, then the whole
//   page, and Narrower comes back the same way;
// - hovering the Add box while its text has focus outlines the box.
// Saves a screenshot of the top of the page per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
// A run takes about half a minute.
//
// Usage, from the checkout: node tests/browser/add_box.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The parts Wider passes through from the text area, as `ui.pick.target` names them.
const OUTWARD = ["page:add-box/textarea", "page:add-box/add-inner", "page:header", "page:whole page"];

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-add-box-"));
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
    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 1100, 900, 640, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark" });
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${info.origin}/`);
      await page.locator(".layout > .primary").waitFor();
      await page.locator("#add").click();
      const inner = page.locator("#add-box .add-inner");
      await inner.waitFor();

      const edges = await page.evaluate(() => {
        const box = document.querySelector("#add-box .add-inner").getBoundingClientRect();
        const column = document.querySelector(".layout > .primary").getBoundingClientRect();
        return { box: [Math.round(box.left), Math.round(box.right)], column: [Math.round(column.left), Math.round(column.right)] };
      });
      check(`${width} px: the Add box lines up with the main column`,
        Math.abs(edges.box[0] - edges.column[0]) <= 1 && Math.abs(edges.box[1] - edges.column[1]) <= 1,
        `box ${edges.box.join("-")}, column ${edges.column.join("-")}`);
      const shot = path.join(work, `add-box-${width}.png`);
      await page.screenshot({ path: shot, clip: { x: 0, y: 0, width, height: 320 } });
      console.error(`  screenshot ${shot}`);

      // On a phone the feedback button sits in the menu; the mode is the same.
      const mode = page.locator("#feedback-mode");
      if (await mode.isVisible()) await mode.click();
      else await page.evaluate(() => startPicking("feedback"));
      await page.locator("#add-box textarea").click();
      const target = () => page.evaluate(() => ui.pick && ui.pick.target);
      const outward = [await target()];
      // On the whole page the box drops Wider, and Narrower once it leads nowhere.
      const wider = page.locator("#pick-box button", { hasText: "Wider" });
      while (outward.length < 6 && (await wider.count()) && !(await wider.isDisabled())) {
        await wider.click();
        outward.push(await target());
      }
      check(`${width} px: Wider moves out from the text area to the box, the header, the whole page`,
        JSON.stringify(outward) === JSON.stringify(OUTWARD), outward.join(" > "));
      const narrower = page.locator("#pick-box button", { hasText: "Narrower" });
      const inward = [await target()];
      while (inward.length < 6 && (await narrower.count()) && !(await narrower.isDisabled())) {
        await narrower.click();
        inward.push(await target());
      }
      check(`${width} px: Narrower comes back the same way`,
        JSON.stringify(inward) === JSON.stringify([...OUTWARD].reverse()), inward.join(" > "));

      // The box's own focus frame gives way to the pick's outline when the pointer is on the box around its text.
      await page.locator("#add-box textarea").focus();
      const frame = await inner.boundingBox();
      await page.mouse.move(frame.x + frame.width - 3, frame.y + frame.height / 2);
      const hovered = await waitFor(() => inner.evaluate((el) => ({
        picked: el.classList.contains("pick-hover"), outline: getComputedStyle(el).outlineStyle,
        focused: el.contains(document.activeElement),
      })), (now) => now.picked);
      check(`${width} px: hovering the focused Add box outlines it`,
        hovered.picked && hovered.focused && hovered.outline !== "none", JSON.stringify(hovered));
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

// The value `read` gives once `ok` holds it, or its last value after 3 s.
async function waitFor(read, ok) {
  const end = Date.now() + 3000;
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
