// Stalled agent work on the page (SPEC SWEEP-20; feedback 264). Marks two agent items stalled four hours ago in the
// page's state responses, one high and one normal, then checks, at desktop and phone width:
// - in All work, both rows carry a "Stalled" chip; the high one's chip is red and its row has the red edge, the
//   normal one's chip is grey and its row has no edge;
// - on Board, the high item's lamp on the top strip is red, the normal one's stays the agents' colour; in the
//   agents' card, which opens on hover, both entries say "stalled" and the group counts both; the legend
//   explains the red lamp.
// Saves a screenshot of each row and of the agents' plate per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/stalled.cjs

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
  const work = workFolder("cockpit-stalled-");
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
    const cookie = `${info.name}=${info.value}`;
    const state = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((response) => response.json());
    // Items with a step for the user show as that step and have no row (VIEW-18).
    const asSteps = new Set([...state.queue, ...state.ready_next, ...state.snoozed].map((step) => step.item_id));
    const agents = state.items.filter((item) => item.ball === "agents" && !item.archived && !asSteps.has(item.id));
    if (agents.length < 2) throw new Error("the copied database has fewer than two items whose next move is the agents'");
    const [high, normal] = agents;
    const since = new Date(Date.now() - 4 * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark" });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/state*", async (route) => {
        // A poll still under way when the context closes has nothing left to answer.
        const response = await route.fetch().catch(() => null);
        if (!response) return;
        const body = await response.json();
        for (const item of body.items) {
          if (item.id === high.id) Object.assign(item, { priority: "high", stalled_since: since });
          else if (item.id === normal.id) Object.assign(item, { priority: "normal", stalled_since: since });
          else item.stalled_since = null;
        }
        body.counts.stalled = 2;
        await route.fulfill({ response, json: body }).catch(() => {});
      });

      await page.goto(`${info.origin}/classic`);
      const highRow = page.locator(`#work [data-item="${high.id}"]`).first();
      const normalRow = page.locator(`#work [data-item="${normal.id}"]`).first();
      await highRow.waitFor();
      const look = (row) => row.evaluate((el) => {
        const chip = el.querySelector(".chip.stalled");
        return {
          stalledRow: el.classList.contains("stalled"), classes: el.className,
          edge: getComputedStyle(el, "::before").boxShadow,
          chip: chip ? chip.textContent : "",
          raised: chip ? chip.classList.contains("raised") : false,
          colour: chip ? getComputedStyle(chip).color : "",
        };
      });
      const highLook = await waitFor(() => look(highRow), (now) => now.chip !== "" && /inset/.test(now.edge));
      const normalLook = await look(normalRow);
      check(`${width} px: the high row says it stalled`, /^Stalled \S/.test(highLook.chip), highLook.chip);
      check(`${width} px: the high row's chip is red`, highLook.raised, JSON.stringify(highLook));
      check(`${width} px: the high row has the red edge`, highLook.stalledRow && /inset/.test(highLook.edge), JSON.stringify(highLook));
      check(`${width} px: the normal row says it stalled`, /^Stalled \S/.test(normalLook.chip), normalLook.chip);
      check(`${width} px: the normal row's chip is grey`, !normalLook.raised && normalLook.colour !== highLook.colour, JSON.stringify(normalLook));
      check(`${width} px: the normal row has no edge`, !normalLook.stalledRow, JSON.stringify(normalLook));
      await highRow.screenshot({ path: path.join(work, `stalled-high-row-${width}.png`) });
      await normalRow.screenshot({ path: path.join(work, `stalled-normal-row-${width}.png`) });

      await page.goto(`${info.origin}/classic`);
      const stripLamp = (item) => page.locator(`#overview .lights.holders .lamps .lamp[data-item="${item.id}"]`).first();
      await stripLamp(high).waitFor({ state: "attached" });
      const entry = (locator) => locator.evaluate((el) => ({
        stalled: el.classList.contains("stalled"),
        words: el.querySelector(".light-stalled")?.textContent || "",
        lamp: getComputedStyle(el.querySelector(".lamp")).backgroundColor,
      }));
      const red = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--lamp-red)";
        document.body.append(probe);
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
      });
      const lampColour = (item) => stripLamp(item).evaluate((el) => getComputedStyle(el).backgroundColor);
      const highLamp = await lampColour(high);
      const normalLamp = await lampColour(normal);
      check(`${width} px: the high item's strip lamp is red`, highLamp === red, `${highLamp}, red is ${red}`);
      check(`${width} px: the normal item's strip lamp is not red`, normalLamp !== red, normalLamp);
      const group = page.locator("#overview .lights.holders .light-group.agents").first();
      await group.hover();
      if (width < 641) await group.click();
      const highEntry = group.locator(".light-item", { hasText: high.title }).first();
      await highEntry.waitFor();
      const highEntryLook = await entry(highEntry);
      const normalEntryLook = await entry(group.locator(".light-item", { hasText: normal.title }).first());
      check(`${width} px: the high item's card lamp is red`, highEntryLook.stalled && highEntryLook.lamp === red, JSON.stringify(highEntryLook));
      check(`${width} px: the high item's entry says it stalled`, /^stalled \S/.test(highEntryLook.words), highEntryLook.words);
      check(`${width} px: the normal item's card lamp is not red`, !normalEntryLook.stalled && normalEntryLook.lamp !== red, JSON.stringify(normalEntryLook));
      check(`${width} px: the normal item's entry says it stalled`, /^stalled \S/.test(normalEntryLook.words), normalEntryLook.words);
      const plate = await page.evaluate(() => document.body.textContent.match(/\d+ stalled/)?.[0] || "");
      check(`${width} px: the agents' plate counts both stalled items`, plate === "2 stalled", plate);
      const legend = await page.evaluate(() => document.body.textContent.includes("Red: urgent or high work none of whose sessions has worked for 30 minutes"));
      check(`${width} px: the legend explains the red lamp`, legend, "no legend row");
      await page.screenshot({ path: path.join(work, `stalled-board-${width}.png`) });
      check(`${width} px: no page errors`, errors.length === 0, errors.join(" | "));
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
    console.error(`  screenshots in ${work}`);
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
