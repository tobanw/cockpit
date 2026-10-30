// The side chat (SPEC MSG-11): a question about an item's work goes to a read-only copy of its session, and the
// session keeps working. Links the item of the first step in the queue to the harness's working fake session in the
// page's state responses, then checks, at desktop and phone width:
// - the box where the item shows (its step's card when the step is in the queue, VIEW-18; else the item's row) shows
//   Ask a fork in the menu of the arrow beside Send once the user writes, while the session works, and
//   Ask shows the question in the item's side chat within 300 ms, with a line saying
//   the copy is reading, and a toast;
// - the fake copy's answer (serve_slow.fake_copy, about 2 s) replaces that line, as rendered Markdown;
// - the side chat shows once on the page;
// - a toast says the answer arrived;
// - "Send to the session" turns into "Sent to the session", and the message goes to the session;
// - no page errors;
// and once, that a state without side chats (a Cockpit from before them, during a deploy) draws with no error.
// Saves screenshots of the filled box and of the side chat per width in the work dir.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database; README.md says what
// it needs) and drives a headless Chromium. Prints one line per check and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/side_chat.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
// serve_slow.py's working session.
const SESSION_B = "22222222-2222-4222-8222-222222222222";

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = workFolder("cockpit-side-chat-");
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
    // A step in the user's queue, else one handed to a session (the queue can be empty). A queued step's item shows
    // as the step's card (VIEW-18); a handed step's item has its row below the queue.
    const step = state.queue[0] || state.with_agents[0];
    if (!step) throw new Error("the copied database has no step in the queue or with a session");
    const queued = step === state.queue[0];
    const itemId = step.item_id;

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: width > 400 ? "light" : "dark" });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      // Generous: the devbox often runs model fits beside this test.
      page.setDefaultTimeout(90000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch().catch(() => null);
        if (!response) return;
        const body = await response.json();
        for (const item of body.items) if (item.id === itemId) item.sessions = [SESSION_B];
        for (const group of ["queue", "ready_next", "snoozed", "with_agents"]) {
          for (const each of body[group]) {
            if (each.item_id === itemId && each.target) Object.assign(each.target, { session_id: SESSION_B, provider: "claude" });
          }
        }
        await route.fulfill({ response, json: body }).catch(() => {});
      });

      await page.goto(`${info.origin}/classic`);
      let row;
      let key;
      if (queued) {
        await page.locator(`#next [data-step], #queue .row[data-step]`).first().waitFor({ state: "attached" });
        await page.evaluate((id) => window.openItemStep(id), itemId);
        row = page.locator(`#next [data-step="${step.id}"], #queue .row.open[data-step="${step.id}"]`).first();
        await row.waitFor();
        key = `msg:step:${step.id}`;
      } else {
        row = page.locator(`#work .row[data-item="${itemId}"]`).first();
        await row.waitFor({ state: "attached" });
        // The item's group may start folded.
        const group = page.locator("#work details.group", { has: page.locator(`.row[data-item="${itemId}"]`) }).first();
        if (!(await group.evaluate((el) => el.open))) await group.locator(":scope > summary").click();
        await row.scrollIntoViewIfNeeded();
        await row.locator(".row-head").click();
        key = `msg:item:${itemId}`;
      }
      const area = row.locator(`textarea[data-key="${key}"]`);
      const question = `How far is the work? (${width})`;
      await area.fill(question);
      // Ask a fork sits in the menu of the arrow attached to Send (feedback 360).
      await row.locator(".composer summary.send-more").click({ noWaitAfter: true });
      const ask = row.locator(".composer button.side-ask");
      check(`${width}: Ask a fork shows in Send's menu while the session works`,
        await ask.isVisible() && (await ask.innerText()).includes("Ask a fork"), await ask.count());
      await row.locator(".composer").first().screenshot({ path: path.join(work, `box-${width}.png`) }).catch(() => {});
      const send = ask;
      // Timed in the page, from the click to the question's line in the side chat.
      await page.evaluate((words) => {
        window.__side = { clickAt: null, shownAt: null };
        document.addEventListener("click", () => { window.__side.clickAt ??= performance.now(); }, { capture: true, once: true });
        new MutationObserver((changes, observer) => {
          if ([...document.querySelectorAll(".side-text")].some((el) => el.textContent === words)) {
            window.__side.shownAt = performance.now();
            observer.disconnect();
          }
        }).observe(document.body, { childList: true, subtree: true });
      }, question);
      await send.click();
      const entry = row.locator(".side-chat .side-entry").last();
      await entry.locator(".side-text", { hasText: question }).waitFor({ timeout: 30000 });
      const timing = await page.evaluate(() => window.__side);
      const shownAfter = Math.round(timing.shownAt - timing.clickAt);
      check(`${width}: the question shows at once`, shownAfter <= 300, `${shownAfter} ms (load average ${os.loadavg()[0].toFixed(0)})`);
      const askedToast = await page.locator("#toast").innerText().catch(() => "");
      check(`${width}: a toast says the copy was asked`, askedToast.includes("the answer shows above the box"), askedToast);
      const reading = await entry.locator(".side-a.asking").count();
      check(`${width}: a line says the copy is reading`, reading === 1, `${reading} lines`);
      await entry.locator(".side-a.prose strong").waitFor({ timeout: 10000 });
      const answer = await entry.locator(".side-a.prose").innerText();
      check(`${width}: the copy's answer shows as Markdown`, answer.includes(`got: ${question}`), answer);
      const toastText = await page.locator("#toast").innerText().catch(() => "");
      check(`${width}: a toast says the answer arrived`, toastText.includes("The side chat has an answer"), toastText);

      const onPage = await page.locator(".side-chat .side-text", { hasText: question }).count();
      check(`${width}: the side chat shows once on the page`, onPage === 1, `${onPage} entries`);

      await entry.locator("button.side-send").click();
      await entry.locator(".side-sent").waitFor({ timeout: 3000 });
      check(`${width}: Send to the session turns into Sent`, true, "");
      const messages = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((response) => response.json());
      const sent = messages.messages.find((message) => message.text === question);
      check(`${width}: the question went to the session as the user's message`,
        Boolean(sent) && sent.session_id === SESSION_B && sent.author === "user", JSON.stringify(sent));

      // A poll's redraw can replace the side chat while the shot is taken; the second try gets the new one.
      const shot = () => row.locator(".side-chat").screenshot({ path: path.join(work, `side-chat-${width}.png`) });
      await shot().catch(shot).catch((error) => console.error(`  (no side chat screenshot at ${width}: ${error.message.split("\n")[0]})`));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${width}: no sideways scroll`, overflow <= 0, `${overflow} px`);

      check(`${width}: no page errors`, errors.length === 0, errors.join("; "));
      await context.close();
    }
    // A state without side chats, as from a Cockpit before them during a deploy.
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch().catch(() => null);
        if (!response) return;
        const body = await response.json();
        delete body.side_chats;
        await route.fulfill({ response, json: body }).catch(() => {});
      });
      await page.goto(`${info.origin}/classic`);
      await page.locator("#work .row").first().waitFor({ state: "attached" });
      await sleep(1500);
      check("a state without side chats draws with no error", errors.length === 0, errors.join("; "));
      await context.close();
    }
    console.error(`screenshots in ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok);
  console.error(`${results.length - failed.length} of ${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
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
