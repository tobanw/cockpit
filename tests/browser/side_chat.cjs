// The side chat (SPEC MSG-11): a question about an item's work goes to a read-only copy of its session, and the
// session keeps working. Links the item of the first step in the queue to the harness's working fake session in the
// page's state responses, then checks, at desktop and phone width:
// - the item's message box offers "Side chat: ask a copy of …" and Ask shows the question in the item's side chat
//   within 300 ms, with a line saying the copy is reading;
// - the fake copy's answer (serve_slow.fake_copy, about 2 s) replaces that line, as rendered Markdown;
// - the box stays on the side chat for the next question;
// - the step's card shows the same side chat above its reply box;
// - a toast says the answer arrived;
// - "Send to the session" turns into "Sent to the session", and the message goes to the session;
// - a question written for the side chat and not yet asked stays one after a reload;
// - no page errors;
// and once, that a state without side chats (a Cockpit from before them, during a deploy) draws with no error.
// Saves a screenshot of the side chat per width in the work dir.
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

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
// serve_slow.py's working session.
const SESSION_B = "22222222-2222-4222-8222-222222222222";

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-side-chat-"));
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
    const step = state.queue[0];
    if (!step) throw new Error("the copied database has no step in the queue");
    const itemId = step.item_id;

    browser = await chromium.launch({ executablePath: CHROMIUM });
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: width > 400 ? "light" : "dark" });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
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

      await page.goto(`${info.origin}/`);
      const row = page.locator(`#work .row[data-item="${itemId}"]`).first();
      await row.waitFor({ state: "attached" });
      // The item's group in All work may start folded.
      const group = page.locator("#work details.group", { has: page.locator(`.row[data-item="${itemId}"]`) }).first();
      if (!(await group.evaluate((el) => el.open))) await group.locator(":scope > summary").click();
      await row.scrollIntoViewIfNeeded();
      await row.locator(".row-head").click();
      const key = `msg:item:${itemId}`;
      const area = row.locator(`textarea[data-key="${key}"]`);
      const question = `How far is the work? (${width})`;
      await area.fill(question);
      const select = row.locator(`select[data-key="${key}:to"]`);
      const values = await select.locator("option").evaluateAll((options) => options.map((option) => option.value));
      check(`${width}: the box offers the side chat`, values.includes(`side:${SESSION_B}`), values.join(", "));
      await select.selectOption(`side:${SESSION_B}`);
      const send = row.locator(".composer button.send");
      check(`${width}: the button says Ask`, (await send.getAttribute("aria-label")) === "Ask", await send.getAttribute("aria-label"));
      // Timed in the page, from the click to the question's line in the side chat.
      await page.evaluate((words) => {
        window.__side = { clickAt: null, shownAt: null };
        document.addEventListener("click", () => { window.__side.clickAt ??= performance.now(); }, { capture: true, once: true });
        new MutationObserver((changes, observer) => {
          if ([...document.querySelectorAll("#work .side-text")].some((el) => el.textContent === words)) {
            window.__side.shownAt = performance.now();
            observer.disconnect();
          }
        }).observe(document.body, { childList: true, subtree: true });
      }, question);
      await send.click();
      const entry = row.locator(".side-chat .side-entry").last();
      await entry.locator(".side-text", { hasText: question }).waitFor({ timeout: 2000 });
      const timing = await page.evaluate(() => window.__side);
      const shownAfter = Math.round(timing.shownAt - timing.clickAt);
      check(`${width}: the question shows at once`, shownAfter <= 300, `${shownAfter} ms (load average ${os.loadavg()[0].toFixed(0)})`);
      const reading = await entry.locator(".side-a.asking").count();
      check(`${width}: a line says the copy is reading`, reading === 1, `${reading} lines`);
      await entry.locator(".side-a.prose strong").waitFor({ timeout: 10000 });
      const answer = await entry.locator(".side-a.prose").innerText();
      check(`${width}: the copy's answer shows as Markdown`, answer.includes(`got: ${question}`), answer);
      const toastText = await page.locator("#toast").innerText().catch(() => "");
      check(`${width}: a toast says the answer arrived`, toastText.includes("The side chat has an answer"), toastText);
      const stillSide = await row.locator(`select[data-key="${key}:to"]`).inputValue().catch(() => "");
      const value = stillSide || await page.evaluate((k) => localStorage.getItem(k), "none");
      check(`${width}: the box stays on the side chat`, value === `side:${SESSION_B}`, value);

      const card = page.locator(`#next [data-step="${step.id}"], #queue [data-step="${step.id}"]`).first();
      if (await card.count()) {
        const onCard = await card.locator(".side-chat .side-text", { hasText: question }).count();
        check(`${width}: the step's card shows the side chat`, onCard === 1, `${onCard} entries`);
      } else {
        check(`${width}: the step's card shows the side chat`, false, "the step's card is not on the page");
      }

      await entry.locator("button.side-send").click();
      await entry.locator(".side-sent").waitFor({ timeout: 3000 });
      check(`${width}: Send to the session turns into Sent`, true, "");
      const messages = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((response) => response.json());
      const sent = messages.messages.find((message) => message.text === question);
      check(`${width}: the question went to the session as the user's message`,
        Boolean(sent) && sent.session_id === SESSION_B && sent.author === "user", JSON.stringify(sent));

      // A poll's redraw can replace the side chat while the shot is taken; the second try gets the new one.
      const shot = () => row.locator(".side-chat").screenshot({ path: path.join(work, `side-chat-${width}.png`) });
      await shot().catch(shot);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${width}: no sideways scroll`, overflow <= 0, `${overflow} px`);

      // A question written for the side chat stays one after a reload (it does not turn into a message).
      const later = `Still there after a reload? (${width})`;
      await row.locator(`select[data-key="${key}:to"]`).selectOption(`side:${SESSION_B}`).catch(() => {});
      await row.locator(`textarea[data-key="${key}"]`).fill(later);
      await page.reload();
      const again = page.locator(`#work .row[data-item="${itemId}"]`).first();
      await again.waitFor({ state: "attached" });
      const regroup = page.locator("#work details.group", { has: page.locator(`.row[data-item="${itemId}"]`) }).first();
      if (!(await regroup.evaluate((el) => el.open))) await regroup.locator(":scope > summary").click();
      if (!(await again.locator(`select[data-key="${key}:to"]`).count())) await again.locator(".row-head").click();
      const kept = await again.locator(`select[data-key="${key}:to"]`).inputValue();
      const keptText = await again.locator(`textarea[data-key="${key}"]`).inputValue();
      check(`${width}: a side chat draft keeps its target over a reload`, kept === `side:${SESSION_B}` && keptText === later, `${kept} / ${keptText}`);
      await again.locator(`textarea[data-key="${key}"]`).fill("");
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
      await page.goto(`${info.origin}/`);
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
