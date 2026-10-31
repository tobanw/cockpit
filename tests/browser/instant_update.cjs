// Every control the user presses on the main page changes the page at once, before the server answers.
//
// Starts serve_slow.py (this checkout's Cockpit on a copy of the live database, every non-GET /api/
// request held 2 s), seeds fresh items, steps and permission requests through the agent API, signs
// in with the harness's cookie, and presses each control. A control passes when the change it should
// make (the step leaves, Next up changes, a toast says what happened, Update shows busy, ...) is on
// the page within LIMIT_MS of the click. With the server held for 2 s, a change that waits for the
// server shows up after about 2000 ms and fails.
//
// Usage, from the checkout: node tests/browser/instant_update.cjs
// See tests/browser/README.md for what it needs.

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { workFolder } = require("./work.cjs");

// Playwright and its Chromium as `npx playwright install chromium` put them on the devbox.
const PLAYWRIGHT = require("path").join(require("os").homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = require("path").join(require("os").homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");

const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = path.join(ROOT, ".venv", "bin", "python");
const LIMIT_MS = 300;
// How long to watch for a late change, so a failure says how late it came.
const WATCH_MS = 3500;
// The fake sessions serve_slow.py lists (tests/conftest.py): SESSION_B is working.
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "instant-test", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// In the page: where things are, leaving out the copies motion.js keeps while a row animates out.
function pageHelpers() {
  const live = (selector) => [...document.querySelectorAll(selector)].filter((el) => !el.closest(".motion-ghost"));
  window.__live = live;
  // Where a step shows: "next", "queue", "ready", "snoozed", "agents" (You handed these, in All work), or null.
  window.__place = (id) => {
    if (live(`#next [data-step="${id}"]`).length) return "next";
    if (live(`#work .with-agents [data-step="${id}"]`).length) return "agents";
    for (const el of live(`#queue [data-step="${id}"]`)) {
      const group = el.closest("details.group");
      if (!group) return "queue";
      const name = group.querySelector(":scope > summary .group-name");
      const words = name && name.firstChild ? name.firstChild.textContent : "";
      if (words === "Ready next") return "ready";
      if (words === "Snoozed") return "snoozed";
    }
    return null;
  };
  // The user's places top to bottom: Next up, then the queue's rows.
  window.__order = () => live("#next [data-step], #queue > .list > .row[data-step]").map((el) => Number(el.dataset.step));
  window.__toast = () => !document.getElementById("toast").hidden;
  window.__busy = () => {
    const el = document.getElementById("update");
    return el.disabled || el.classList.contains("busy");
  };
  // Watch for `effect` (an expression over `arg`) from the next click on. Returns true when it holds already.
  // `hideToast`: a toast left from an earlier press goes first, so only a new one counts.
  window.__arm = (effect, arg, hideToast) => {
    if (hideToast) document.getElementById("toast").hidden = true;
    const holds = new Function("arg", `return Boolean(${effect});`);
    if (holds(arg)) return true;
    const probe = { clickAt: null, effectAt: null, mutationAt: null, error: null };
    const test = () => {
      if (probe.clickAt === null || probe.effectAt !== null) return;
      try {
        if (holds(arg)) probe.effectAt = performance.now();
      } catch (error) {
        probe.error = String(error);
      }
    };
    const observer = new MutationObserver(() => {
      if (probe.clickAt !== null && probe.mutationAt === null) probe.mutationAt = performance.now();
      test();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const onClick = () => {
      probe.clickAt = performance.now();
      // After the click's own handlers have run.
      setTimeout(test, 0);
    };
    window.addEventListener("click", onClick, { capture: true, once: true });
    const tick = () => {
      test();
      if (probe.effectAt === null && !probe.stopped) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    probe.stop = () => {
      probe.stopped = true;
      observer.disconnect();
      window.removeEventListener("click", onClick, { capture: true });
    };
    window.__probe = probe;
    return false;
  };
}

async function main() {
  const work = workFolder("cockpit-instant-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_slow.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  try {
    const info = await harnessUp(work, server);
    const seeded = await seed(info, work);
    browser = await chromium.launch({ executablePath: CHROMIUM });
    const results = await pressAll(browser, info, seeded);
    report(results, work);
    process.exitCode = results.some((result) => result.verdict !== "pass") ? 1 : 0;
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
}

// The harness's cookie file, once it is written and the server answers.
async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const end = Date.now() + 60e3;
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`serve_slow.py exited with ${server.exitCode}`);
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      const up = await fetch(`${info.origin}/healthz`).then((response) => response.ok, () => false);
      if (up) return info;
    }
    await sleep(200);
  }
  throw new Error("serve_slow.py did not come up within 60 s");
}

async function call(origin, headers, method, url, body) {
  const response = await fetch(`${origin}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// Fresh items, steps and permission requests for this run; each request waits 2 s, so they go in parallel.
async function seed(info, work) {
  const agent = (method, url, body) => call(info.origin, AGENT, method, url, body);
  const user = (method, url, body) => call(info.origin,
    { cookie: `${info.name}=${info.value}`, origin: info.origin, "content-type": "application/json" }, method, url, body);
  const run = Date.now();
  const names = ["reorder", "timer", "answer", "send", "archive", "undo", "dismiss", "snooze", "feedback", "run", "allow",
    "complete", "redo", "closing", "close"];
  // The copied database's open steps are snoozed, so this run's steps take the user's places.
  const copied = await user("GET", "/api/state");
  await Promise.all([...copied.queue, ...copied.ready_next].map((step) => user("POST", `/api/steps/${step.id}/snooze`, { until: "2099-01-01T08:00:00Z" })));
  await Promise.all(names.map((name) => agent("PUT", "/api/items", { key: `note:instant-${run}-${name}`, title: `Instant test: ${name}`, priority: "urgent" })));
  const extra = {
    timer: { body: "Instant test body: its card's clock has the timer's play." },
    run: { command: { run: "true", cwd: work, explain: "Does nothing." } },
    allow: { permission: { list: "allow", rule: `Bash(echo instant-${run}:*)` } },
    closing: { answers: [{ text: "I've sent it myself; close", closes: true }, "Change it"] },
  };
  const steps = {};
  const put = async (name) => {
    const answer = await agent("POST", "/api/steps", {
      item_key: `note:instant-${run}-${name}`, need: `instant-${name}-${run}`, ask: `Instant test: ${name}`, score: 100,
      answers: ["Works", "Change it"], session_id: SESSION_B, ...(extra[name] || {}),
    });
    steps[name] = answer.step.id;
  };
  // "reorder" first, so it is the oldest of equal ranks and Next up, with its timer running as on a
  // step the user is on (NEXT-16).
  await put("reorder");
  await user("POST", `/api/steps/${steps.reorder}/timer/start`);
  await Promise.all(names.slice(1).map(put));
  // A second open step on these items, so their key is Done or Archive, not the last step's finish panel (CONTROL-15).
  await Promise.all(["archive", "undo"].map((name) => agent("POST", "/api/steps", {
    item_key: `note:instant-${run}-${name}`, need: `instant-${name}-other-${run}`, ask: `Instant test: ${name}, other step`, score: 1,
    session_id: SESSION_B,
  })));
  const requests = {};
  await Promise.all(["allow", "deny"].map(async (name) => {
    const answer = await agent("POST", "/api/permissions/requests", {
      kind: "asked", session_id: SESSION_B, cwd: work, tool_name: "Bash", tool_input: { command: `echo instant-${name}-${run}` },
      tool_use_id: "", reason: "instant test",
    });
    requests[name] = answer.id;
  }));
  return { run, steps, requests };
}

async function pressAll(browser, info, { run, steps, requests }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, bypassCSP: true });
  await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
  await context.addInitScript(pageHelpers);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const inflight = new Set();
  page.on("request", (request) => { if (request.method() !== "GET" && request.url().includes("/api/")) inflight.add(request); });
  // The server has answered once its response comes in; a fetch that never reads the body (presence.js)
  // gets no requestfinished.
  page.on("response", (response) => inflight.delete(response.request()));
  page.on("requestfinished", (request) => inflight.delete(request));
  page.on("requestfailed", (request) => inflight.delete(request));
  // The page's API traffic, for an error that needs to say what the page had asked and heard.
  const traffic = [];
  const note = (what, request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/presence") traffic.push({ at: Date.now(), line: `${what} ${request.method()} ${url.pathname}` });
  };
  page.on("request", (request) => note("ask", request));
  page.on("response", (response) => note("answer", response.request()));
  const trafficTail = () => traffic.slice(-8).map(({ at, line }) => `${at - Date.now()} ms ${line}`).join(" | ");
  await page.goto(`${info.origin}/classic`);
  await page.waitForSelector("#next .card, #next .empty, #queue .row", { timeout: 15e3 });

  const results = [];
  // Each result as it comes, so a slow run shows where it is.
  const record = (result) => {
    results.push(result);
    console.error(`  ${result.verdict} ${result.name}${result.ms === undefined ? "" : ` (${result.ms} ms)`}${result.note ? `: ${result.note}` : ""}`);
  };

  // Waits until the page's writes have answered and the redraw after them is in.
  async function settle() {
    const end = Date.now() + 20e3;
    while (inflight.size && Date.now() < end) await sleep(50);
    if (inflight.size) console.error(`  still waiting on ${[...inflight].map((request) => `${request.method()} ${new URL(request.url()).pathname}`).join(", ")}`);
    await sleep(800);
  }

  // Records whether the server, too, has the step in the user's queue or ready next within 8 s. An undo's
  // request goes only once the request it undoes was answered, so it can still be on its way.
  async function serverClosed(name, id) {
    const start = Date.now();
    let where = null;
    while (Date.now() - start < 8e3) {
      where = await page.evaluate(async (stepId) => {
        const state = await (await fetch("/api/state")).json();
        return ["queue", "ready_next", "snoozed", "with_agents"].find((list) => state[list].some((step) => step.id === stepId)) || "closed";
      }, id);
      if (where === "closed") {
        record({ name, verdict: "pass", note: `${Date.now() - start} ms after the writes had settled` });
        return;
      }
      await sleep(250);
    }
    record({ name, verdict: "fail", note: `the step is still in ${where}` });
  }

  async function serverHasBack(name, id) {
    const start = Date.now();
    let where = null;
    while (Date.now() - start < 8e3) {
      where = await page.evaluate(async (stepId) => {
        const state = await (await fetch("/api/state")).json();
        return ["queue", "ready_next", "snoozed", "with_agents"].find((list) => state[list].some((step) => step.id === stepId)) || "closed";
      }, id);
      if (where === "queue" || where === "ready_next") {
        record({ name, verdict: "pass", note: `${Date.now() - start} ms after the writes had settled` });
        return;
      }
      await sleep(250);
    }
    record({ name, verdict: "error", note: `the server has the step under ${where} 8 s after the writes had settled` });
  }

  // Arms the watch, clicks `target`, and records how long until `effect` held. A press on the
  // toast's own button keeps the toast.
  async function press(name, target, effect, arg) {
    const hideToast = !(await target.evaluate((el) => Boolean(el.closest("#toast")), null, { timeout: 5000 }));
    if (await page.evaluate(([source, value, hide]) => window.__arm(source, value, hide), [effect, arg, hideToast])) {
      record({ name, verdict: "error", note: "the expected change was on the page before the press" });
      return;
    }
    await target.click({ timeout: 5000 });
    await page.waitForFunction(() => window.__probe.effectAt !== null || window.__probe.error !== null, null, { timeout: WATCH_MS, polling: 16 })
      .catch(() => {});
    const probe = await page.evaluate(() => {
      const { clickAt, effectAt, mutationAt, error } = window.__probe;
      window.__probe.stop();
      return { clickAt, effectAt, mutationAt, error };
    });
    if (probe.clickAt === null) { record({ name, verdict: "error", note: "the click did not reach the page" }); return; }
    const ms = probe.effectAt === null ? null : Math.round(probe.effectAt - probe.clickAt);
    const firstChange = probe.mutationAt === null ? null : Math.round(probe.mutationAt - probe.clickAt);
    record({ name, verdict: ms !== null && ms <= LIMIT_MS ? "pass" : "fail", ms, firstChange, note: probe.error || "" });
  }

  // Runs one control's preparation and press; a control that cannot be reached is an error, not a stop.
  async function control(name, work) {
    try {
      await work();
    } catch (error) {
      record({ name, verdict: "error", note: error.message.split("\n")[0] });
    }
  }

  async function openGroup(words) {
    // With agents and Finished this week are below the queue (VIEW-18); the rest are the queue's.
    const summary = page.locator(`${["With agents", "Finished this week"].includes(words) ? "#work" : "#queue"} details.group > summary`).filter({ hasText: words }).first();
    if (!(await summary.evaluate((el) => el.parentElement.open))) await summary.click();
  }

  // The steps closed in the last day, folded at the end of Finished this week (VIEW-20).
  async function openClosedSteps() {
    await openGroup("Finished this week");
    const summary = page.locator("#work details.closed-steps > summary").first();
    if (!(await summary.evaluate((el) => el.parentElement.open))) await summary.click();
  }

  // The step's full card: Next up, or its row opened (in its group, behind "Show more" if need be).
  async function card(id) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const where = await page.evaluate((step) => window.__place(step), id);
      if (where === "next") return page.locator(`#next [data-step="${id}"]`).first();
      if (where === null) {
        if (await showAllQueue()) continue;
        throw new Error(`step ${id} is not on the page (${await whereIs(id)}; traffic: ${trafficTail()})`);
      }
      if (where === "agents") throw new Error(`step ${id} is under You handed these`);
      if (where === "ready") await openGroup("Ready next");
      if (where === "snoozed") await openGroup("Snoozed");
      const row = page.locator(`#queue .row[data-step="${id}"]`).first();
      if (!(await row.evaluate((el) => el.classList.contains("open")))) {
        await row.locator(".row-head .row-age").click();
        await page.waitForSelector(`#queue .row.open[data-step="${id}"] .actions`, { timeout: 5000 });
      }
      return row;
    }
    throw new Error(`step ${id} did not show (${await whereIs(id)}; traffic: ${trafficTail()})`);
  }

  // Opens the queue's rows behind "Show N more"; false when none are hidden.
  async function showAllQueue() {
    const more = page.locator("#queue > .list > .more-row button");
    if (!(await more.count()) || !/^Show \d+ more/.test(await more.textContent())) return false;
    await more.click();
    return true;
  }

  // For an error: the step's elements on the page and the lists of the page's state that hold it.
  function whereIs(id) {
    return page.evaluate((step) => {
      const els = [...document.querySelectorAll(`[data-step="${step}"]`)].map((el) => {
        const group = el.closest("details.group");
        const name = group && group.querySelector(":scope > summary .group-name");
        return `${el.className}${el.closest(".motion-ghost") ? " (ghost)" : ""} in ${name ? name.firstChild.textContent : el.closest("[id]").id}`;
      });
      /* global ui */
      const lists = typeof ui === "undefined" || !ui.state ? "no state"
        : ["queue", "ready_next", "snoozed", "with_agents"].filter((list) => ui.state[list].some((other) => other.id === step)).join(", ") || "in no list";
      const pending = typeof ui === "undefined" ? ""
        : `, ${ui.pending.size} pending changes, last redraw ${Date.now() - ui.renderedAt} ms ago`;
      const active = document.activeElement;
      const focus = active && active !== document.body
        ? `${active.tagName.toLowerCase()}${active.dataset.key ? `[data-key=${active.dataset.key}]` : ""} in #${active.closest("[id]") && active.closest("[id]").id}`
        : "none";
      return `on the page: ${els.join("; ") || "nothing"}; state: ${lists}${pending}; focus: ${focus}`;
    }, id);
  }

  async function menuEntry(cardEl, menu, words) {
    await cardEl.locator(`.actions details.menu.${menu} > summary`).click();
    const entries = cardEl.locator(`.actions details.menu.${menu} .menu-list button`);
    return words ? entries.filter({ hasText: words }).first() : entries.first();
  }

  async function openRequest(id) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const el = page.locator(`#blocked [data-request="${id}"]`).first();
      if (!(await el.count())) {
        const more = page.locator("#blocked .more-row");
        if (await more.count()) { await more.click(); continue; }
        throw new Error(`request ${id} is not on the page`);
      }
      if (await el.evaluate((node) => node.classList.contains("blocked-line"))) { await el.click(); continue; }
      return el;
    }
    throw new Error(`request ${id} did not open`);
  }

  const gone = (id) => `window.__place(${id}) === null`;

  // Resorted (NEXT-16): the step the user is on keeps its place when its rank drops, and shows Resorted;
  // a press puts it in its ranked place and Next up shows the highest-ranked step.
  await control("Resorted", async () => {
    await call(info.origin, AGENT, "PUT", "/api/items", { key: `note:instant-${run}-reorder`, priority: "low" });
    const button = `#next [data-step="${steps.reorder}"] .reorder`;
    await page.waitForSelector(button, { timeout: 15e3 });
    await press("Resorted", page.locator(button),
      `window.__order()[0] !== ${steps.reorder} && window.__place(${steps.reorder}) === "queue"`, {});
  });
  await settle();

  // Timer: play and pause on the card's clock, then pause from the header chip, which then turns into the
  // paused chip (TRACK-6).
  await control("Timer: play (step card)", async () => {
    const el = await card(steps.timer);
    await press("Timer: play (step card)", el.locator(".step-timer:not(.running) .timer-button"),
      `window.__live('[data-step="${steps.timer}"] .step-timer.running').length > 0`, {});
  });
  await settle();
  await control("Timer: pause (step card)", async () => {
    const el = await card(steps.timer);
    await press("Timer: pause (step card)", el.locator(".step-timer.running .timer-button"),
      `window.__live('[data-step="${steps.timer}"] .step-timer.running').length === 0`, {});
  });
  await settle();
  await control("Timer: pause (header chip)", async () => {
    const el = await card(steps.timer);
    await el.locator(".step-timer:not(.running) .timer-button").click();
    await settle();
    await press("Timer: pause (header chip)", page.locator("#timer .timer-button"), "!document.querySelector('#timer .timer-chip:not(.paused)')", {});
  });
  await settle();

  await control("Priority tag (raise)", async () => {
    const el = await card(steps.timer);
    await press("Priority tag (raise)", el.locator("button.prio").first(),
      `window.__live('[data-step="${steps.timer}"] button.prio.prio-low').length > 0`, {});
  });
  await settle();

  await control("One-click answer", async () => {
    const el = await card(steps.answer);
    await press("One-click answer", el.locator(".answers button.answer").first(),
      `window.__place(${steps.answer}) === "agents" && window.__toast()`, {});
  });
  await settle();
  // The answer goes to the working fake session, so it waits for the turn to end (MSG-3); the next poll
  // shows it waiting with Interrupt and send.
  await control("Interrupt and send (You handed these)", async () => {
    await openGroup("With agents");
    const waiting = `#work .with-agents li[data-step="${steps.answer}"] button.interrupt`;
    await page.locator(waiting).first().waitFor({ timeout: 12e3 });
    await press("Interrupt and send (You handed these)", page.locator(waiting).first(), `window.__live('${waiting}').length === 0`, {});
  });
  await settle();
  await control("Take back (You handed these)", async () => {
    await openGroup("With agents");
    const button = page.locator(`#work .with-agents li[data-step="${steps.answer}"] button[aria-label^="Take back"]`).first();
    await press("Take back (You handed these)", button,
      `window.__place(${steps.answer}) !== "agents" && window.__place(${steps.answer}) !== null`, {});
  });
  await settle();

  await control("Send (step composer)", async () => {
    const el = await card(steps.send);
    await el.locator(`textarea[data-key="msg:step:${steps.send}"]`).fill(`Instant test reply ${run}`);
    await press("Send (step composer)", el.locator(".composer:not(.feedback-box) button.send").first(),
      `window.__place(${steps.send}) === "agents" && window.__toast()`, {});
    // The user presses the toast's Take back while the hand-off is still on its way.
    await press("Take back (toast, right after Send)", page.locator("#toast button", { hasText: "Take back" }),
      `window.__place(${steps.send}) !== "agents" && window.__place(${steps.send}) !== null`, {});
  });
  await settle();
  await serverHasBack("Take back reaches the server", steps.send);

  await control("Archive", async () => {
    const el = await card(steps.archive);
    await press("Archive", el.locator('.actions button:is([aria-label^="Archive"], [aria-label^="Done"])').first(),
      `${gone(steps.archive)} && window.__toast()`, {});
  });
  await settle();
  await control("Reopen (Closed)", async () => {
    await openClosedSteps();
    const row = page.locator("#work .closed-list li").filter({ hasText: "Instant test: archive" }).first();
    await press("Reopen (Closed)", row.locator('button[aria-label^="Reopen"]'),
      `!window.__live("#work .closed-list li").some((li) => li.textContent.includes("Instant test: archive")) || window.__place(${steps.archive}) !== null`, {});
  });
  await settle();
  await control("Undo (toast, right after Archive)", async () => {
    const el = await card(steps.undo);
    await press("Archive (second step)", el.locator('.actions button:is([aria-label^="Archive"], [aria-label^="Done"])').first(),
      `${gone(steps.undo)} && window.__toast()`, {});
    await press("Undo (toast, right after Archive)", page.locator("#toast button", { hasText: "Undo" }),
      `window.__place(${steps.undo}) !== null`, {});
  });
  await settle();
  await serverHasBack("Undo reaches the server", steps.undo);

  await control("Dismiss (More menu)", async () => {
    const el = await card(steps.dismiss);
    const entry = await menuEntry(el, "more", "Dismiss");
    await press("Dismiss (More menu)", entry, `${gone(steps.dismiss)} && window.__toast()`, {});
  });
  await settle();

  // Task done on the item's last step completes the item in one press (CONTROL-15, feedback 265).
  await control("Task done", async () => {
    const el = await card(steps.complete);
    await press("Task done", el.locator(".actions button.task-done").first(), `${gone(steps.complete)} && window.__toast()`, {});
  });
  await settle();
  await control("Undo (toast, right after Task done)", async () => {
    const el = await card(steps.redo);
    await press("Task done (second item)", el.locator(".actions button.task-done").first(), `${gone(steps.redo)} && window.__toast()`, {});
    await press("Undo (toast, right after Task done)", page.locator("#toast button", { hasText: "Undo" }),
      `window.__place(${steps.redo}) !== null`, {});
  });
  await settle();
  await serverHasBack("Undo of Task done reaches the server", steps.redo);
  // Task done takes what the reply box holds as the user's last message (item 393): its key says so, one press
  // completes the task, and the server takes the close.
  await control("Task done + send (last message)", async () => {
    const el = await card(steps.redo);
    await el.locator(`textarea[data-key="msg:step:${steps.redo}"]`).first().fill("Instant test: one last message");
    const words = await el.locator(".actions button.task-done .label").first().textContent();
    if (words !== "Task done + send") throw new Error(`the key reads ${JSON.stringify(words)}`);
    await press("Task done + send (last message)", el.locator(".actions button.task-done").first(), `${gone(steps.redo)} && window.__toast()`, {});
  });
  await settle();
  await serverClosed("Task done + send reaches the server", steps.redo);

  await control("Closing answer", async () => {
    const el = await card(steps.closing);
    await press("Closing answer", el.locator(".answers button.answer.closes").first(), `${gone(steps.closing)} && window.__toast()`, {});
  });
  await settle();

  await control("Close item (More menu)", async () => {
    const el = await card(steps.close);
    const entry = await menuEntry(el, "more", "Close item");
    await press("Close item: open box", entry, `window.__live('[data-step="${steps.close}"] .close-box').length > 0`, {});
    const box = page.locator(`[data-step="${steps.close}"] .close-box`).first();
    await box.locator("textarea").fill("Instant test: not needed any more");
    await press("Close item: Close item", box.locator("button.close-item"), `${gone(steps.close)} && window.__toast()`, {});
  });
  await settle();

  await control("Snooze (menu time)", async () => {
    const el = await card(steps.snooze);
    const entry = await menuEntry(el, "snooze", null);
    await press("Snooze (menu time)", entry, `${gone(steps.snooze)} && window.__toast()`, {});
  });
  await settle();
  // Once the server answered and its state is in, the step shows under Snoozed. A poll (5 s) may
  // bring it; when it never shows, a redraw puts it there so Unsnooze can still be pressed.
  await control("Snoozed row shows", async () => {
    const start = Date.now();
    const shown = await page.waitForFunction((id) => window.__place(id) === "snoozed", steps.snooze, { timeout: 6000, polling: 50 })
      .then(() => true, () => false);
    if (shown) { record({ name: "Snoozed row shows", verdict: "pass", note: `${Date.now() - start} ms after the server's answer had settled` }); return; }
    const where = await whereIs(steps.snooze);
    /* global render */
    await page.evaluate(() => render(false));
    throw new Error(`not under Snoozed 6 s after the server's answer (${where})`);
  });
  await control("Unsnooze", async () => {
    const el = await card(steps.snooze);
    await press("Unsnooze", el.locator(".actions button", { hasText: "Unsnooze" }).first(),
      `window.__place(${steps.snooze}) !== "snoozed"`, {});
  });
  await settle();

  await control("Feedback on a step: Send", async () => {
    const el = await card(steps.feedback);
    const entry = await menuEntry(el, "more", "Feedback on steps like this");
    await press("Feedback on a step: open box", entry, `window.__live('[data-step="${steps.feedback}"] .feedback-box').length > 0`, {});
    const box = page.locator(`[data-step="${steps.feedback}"] .feedback-box`).first();
    await box.locator(`textarea[data-key="fb:step:${steps.feedback}"]`).fill(`Instant test feedback ${run}`);
    await press("Feedback on a step: Send", box.locator("button.send"),
      `window.__live('[data-step="${steps.feedback}"] .feedback-box').length === 0 && window.__toast()`, {});
  });
  await settle();

  await control("Run (step command)", async () => {
    const el = await card(steps.run);
    await press("Run (step command)", el.locator(".step-run button.primary", { hasText: "Run" }),
      `window.__place(${steps.run}) === "agents" && window.__toast()`, {});
  });
  await settle();
  await control("Allow (step permission)", async () => {
    const el = await card(steps.allow);
    await press("Allow (step permission)", el.locator(".step-run button.primary", { hasText: "Allow" }),
      `window.__place(${steps.allow}) === "agents" && window.__toast()`, {});
  });
  await settle();

  await control("Allow (permission card)", async () => {
    const el = await openRequest(requests.allow);
    await press("Allow (permission card)", el.locator(".actions button.primary", { hasText: "Allow" }).first(),
      `!window.__live('#blocked [data-request="${requests.allow}"]').length`, {});
  });
  await settle();
  await control("Deny (permission card)", async () => {
    const el = await openRequest(requests.deny);
    await press("Deny (permission card)", el.locator('.actions button[aria-label^="Deny"]').first(),
      `!window.__live('#blocked [data-request="${requests.deny}"]').length`, {});
  });
  await settle();

  await control("Add: submit", async () => {
    await press("Add: open box", page.locator("#add"), "!document.getElementById('add-box').hidden", {});
    await page.locator('#add-box textarea[data-key="add:new"]').fill(`Instant test to-do ${run}`);
    await press("Add: submit", page.locator("#add-box .add-foot button.primary"), 'window.__toast()', {});
  });
  await settle();

  await control("Feedback mode: Send", async () => {
    await press("Feedback mode: button", page.locator("#feedback-mode"),
      "document.body.classList.contains('picking') && !document.getElementById('pick-bar').hidden", {});
    await press("Feedback mode: pick a part", page.locator("#goals h2").first(), "!document.getElementById('pick-box').hidden", {});
    await page.locator('#pick-box textarea[data-key="fb:pick"]').fill(`Instant test pick feedback ${run}`);
    await press("Feedback mode: Send", page.locator("#pick-box .actions button", { hasText: "Send" }),
      "document.getElementById('pick-box').hidden && window.__toast()", {});
  });
  await settle();

  // A new goal goes on top of the list.
  const goal = `Instant test goal ${run}`;
  const goalRows = "window.__live('#goals li[data-goal]')";
  await control("Priorities: Add", async () => {
    const box = page.locator("#goals .quick-box");
    await box.locator("textarea").fill(goal);
    await press("Priorities: Add", box.locator("button.send"), `${goalRows}[0]?.querySelector('textarea').value === arg.goal`, { goal });
  });
  await settle();
  await control("Priorities: Pause", async () => {
    const row = page.locator("#goals li[data-goal]").first();
    await press("Priorities: Pause", row.locator('button[aria-label^="Pause"]'), `${goalRows}[0]?.classList.contains('paused')`, {});
  });
  await settle();
  await control("Priorities: Drop", async () => {
    const row = page.locator("#goals li[data-goal]").first();
    await press("Priorities: Drop", row.locator('button[aria-label^="Drop"]'),
      `!${goalRows}.some((li) => li.querySelector('textarea').value === arg.goal)`, { goal });
  });
  await settle();

  await control("Full sweep now", async () => {
    if (await page.evaluate(() => window.__busy())) throw new Error(`Update was already busy: ${await page.locator("#update").getAttribute("title")}`);
    await page.locator("#sweep-status details.menu > summary").click();
    await press("Full sweep now", page.locator("#sweep-status .menu-list button").first(), "window.__busy()", {});
  });
  await settle();
  await control("Update", async () => {
    if (await page.evaluate(() => window.__busy())) throw new Error(`Update was busy before the press: ${await page.locator("#update").getAttribute("title")}`);
    await press("Update", page.locator("#update"), "window.__busy()", {});
  });
  await settle();

  for (const message of pageErrors) record({ name: "page error", verdict: "error", note: message });
  await context.close();
  return results;
}

function report(results, work) {
  const pad = (text, width) => String(text).padEnd(width);
  console.log(`\n${pad("control", 38)}${pad("result", 8)}${pad("changed after", 15)}${pad("first DOM change", 18)}note`);
  for (const result of results) {
    const ms = result.ms === undefined ? "" : result.ms === null ? `> ${WATCH_MS} ms` : `${result.ms} ms`;
    const first = result.firstChange === undefined || result.firstChange === null ? "" : `${result.firstChange} ms`;
    console.log(`${pad(result.name, 38)}${pad(result.verdict, 8)}${pad(ms, 15)}${pad(first, 18)}${result.note || ""}`);
  }
  const failed = results.filter((result) => result.verdict !== "pass").length;
  console.log(`\n${results.length - failed} of ${results.length} passed (limit ${LIMIT_MS} ms; the server holds every write 2 s). Work dir: ${work}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
