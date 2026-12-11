// The briefing card (SPEC NEXT-71 to NEXT-75). It checks:
// - a new card opens on Ask, What, Recommendation and Why, each under its bold label, with nested details folded;
// - a card that came back opens on where the user left off, marks what changed and folds what they read;
// - the rename and fresh-session suggestions act on one press;
// - live chat answers in a panel beside the card, sends nothing to the session until the user answers the card, and
//   keeps the words being typed across a redraw;
// - nothing scrolls sideways, and no page errors or Content Security Policy errors.
//
// Starts serve_preview.py (this checkout's Cockpit on a synthetic database; README.md says what it needs) and drives
// headless Chromium at desktop width in light and phone width in dark. Prints one line per check, saves screenshots
// in SHOTS_DIR (default: a temporary directory) and exits 1 when one failed.
//
// Usage, from the checkout: node tests/browser/briefing_card.cjs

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
const SHOTS = process.env.SHOTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-briefing-shots-"));
// The preview's working session, whose folder is its own work folder, so Cockpit may copy it.
const SESSION = "22222222-2222-4222-8222-222222222222";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "briefing-test", "content-type": "application/json" };

const { chromium } = require(PLAYWRIGHT);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EXPORT_BRIEF = {
  what: "Exports leave out **done tasks**, so a list downloaded for records is incomplete.",
  recommendation: "**Include done tasks** and add a Status column. You decide whether old exports need a note.",
  why: "People expect a full copy. A toggle adds a setting nobody has asked for.",
};
const EXPORT_DETAILS = [
  { title: "How export works today", body: "It reads **open tasks** only, one row each.", children: [
    { title: "The filter that drops them", body: "The export query keeps rows whose status is open." },
    { title: "Who it affects", body: "Anyone with a finished list, such as a **moving checklist**." },
  ] },
  { title: "Other options", body: "A toggle in the export window, off by default." },
  { title: "What I checked", body: "Exported a list of 40 tasks; 12 done ones were missing." },
];
const REMINDER_BRIEF = {
  what: "Reminders fire an hour late for people who **changed time zone** after setting them.",
  recommendation: "Keep the **wall-clock time**: a 9:00 reminder stays 9:00 wherever you are.",
  why: "That is what the reminder text promises. Keeping the instant surprises travellers.",
};
const REMINDER_DETAILS = [
  { title: "How reminders are stored", body: "As one instant, with the zone dropped." },
  { title: "Effect on shared lists", body: "Each person sees their own 9:00." },
];

async function main() {
  const work = workFolder("cockpit-briefing-");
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
    const agent = (method, url, body) => call(info.origin, AGENT, method, url, body);
    const item = async (key, title) => agent("PUT", "/api/items", { key, title, sessions: [SESSION], stage: "building",
      summary: `${title}: the session is working through it.` });
    const put = (key, fields) => agent("POST", "/api/steps", { item_key: key, need: "decide", ...fields });

    browser = await chromium.launch({ executablePath: CHROMIUM });
    const host = new URL(info.origin).hostname;
    const errors = [];
    const open = async (width, height, colorScheme) => {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: "reduce" });
      await context.addCookies([{ name: info.name, value: info.value, domain: host, path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (/Content Security Policy/.test(message.text())) errors.push(message.text()); });
      await page.goto(info.origin);
      await page.locator("#next .next-card").waitFor({ timeout: 20e3 });
      return page;
    };
    const card = (page) => page.locator("#next .next-card").first();
    // The window grows to the card's height for the shot, so the pinned reply box covers none of it. The pause lets a
    // card that is still fading in finish.
    const shot = async (page, name) => {
      const size = page.viewportSize();
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      await page.setViewportSize({ width: size.width, height: Math.max(size.height, height + 80) });
      await sleep(1200);
      await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
      await page.setViewportSize(size);
    };
    const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

    // The seeded board's own steps make way, so each card under test is Next up.
    const seeded = await user("GET", "/api/state");
    for (const group of ["queue", "ready_next", "snoozed", "with_agents"]) {
      for (const step of seeded[group]) await user("POST", `/api/steps/${step.id}/dismiss`, {});
    }

    // A named team keeps the team question off the page.
    await user("PUT", "/api/team", { team: "Alex: lists and sharing" });

    // A new card.
    await item("note:export-done", "Export done tasks");
    await put("note:export-done", { ask: "export drops done tasks; include them?", score: 80, brief: EXPORT_BRIEF,
      details: EXPORT_DETAILS, answers: ["Include them", "Add a toggle instead"], size: "small", progress: 0,
      core_links: [{ label: "tasks#14", url: "https://example.test/tasks/14" }] });
    const desk = await open(1280, 900, "light");
    await card(desk).locator(".brief").waitFor();
    const labels = await card(desk).locator(".field-label").allTextContents();
    check("the new card labels Ask, What, Recommendation, Why, More detail and Links",
      ["Ask:", "What:", "Recommendation:", "Why:", "More detail:", "Links:"].every((label) => labels.includes(label)), JSON.stringify(labels));
    check("a new card shows no Where we left off", await card(desk).locator(".where-left").count() === 0, "");
    check("details start folded", await card(desk).locator("details.detail[open]").count() === 0, "");
    await shot(desk, "1-new-desktop");
    await card(desk).locator("details.detail > summary", { hasText: "How export works today" }).click();
    await card(desk).locator("details.detail > summary", { hasText: "The filter that drops them" }).click();
    const deeper = card(desk).locator(".detail .detail .prose", { hasText: "status is open" });
    check("a section opens onto a deeper one", await deeper.waitFor({ timeout: 5e3 }).then(() => true, () => false), "");
    await shot(desk, "2-new-deep-desktop");

    // A card that comes back.
    await item("note:reminder-zones", "Fix things");
    const back = await put("note:reminder-zones", { ask: "reminders drift after travel; keep wall-clock time?", score: 95,
      brief: REMINDER_BRIEF, details: REMINDER_DETAILS, answers: ["Keep wall-clock", "Keep the instant"] });
    await user("POST", `/api/steps/${back.step.id}/hand-off`, { text: "Does this change reminders people already set?" });
    await put("note:reminder-zones", {
      brief: { ...REMINDER_BRIEF,
        recommendation: "Keep the **wall-clock time**, and **move existing reminders** once, on deploy.",
        since_last: "**Yes, 312 existing reminders** would move. I can convert them without changing when any fires today." },
      details: [...REMINDER_DETAILS, { title: "Converting existing reminders", body: "One pass, reversible for a week." }],
      answers: ["Convert them", "Leave old ones"],
      suggested_title: { title: "Reminder time zones" },
      suggested_session: { reason: "Half of this session was about the build, not reminders.",
        context: "Reminders store an instant. Keep wall-clock time; convert the 312 existing ones." },
    });
    await agent("POST", `/api/steps/${back.step.id}/return`, {});
    await desk.reload();
    // The page keeps showing the task being read, so open the returned one from the sidebar.
    await desk.getByText("Fix things", { exact: true }).first().click();
    await card(desk).locator(".where-left").waitFor({ timeout: 20e3 });
    const where = await card(desk).locator(".where-left").innerText();
    check("a returned card opens on the summary, what was asked and what happened since",
      ["Summary:", "You asked:", "reminders people already set", "Since last turn:", "312 existing reminders"].every((words) => where.includes(words)), where);
    const brief = await card(desk).locator(":scope > .brief").innerText();
    check("the briefing keeps the changed recommendation and folds the unchanged What and Why",
      brief.includes("Updated") && !brief.includes("What:") && !brief.includes("Why:"), brief);
    check("the new section is marked and the read ones are folded",
      await card(desk).locator(".details:not(.read-folds) > details.detail").count() === 1
      && await card(desk).locator(".details:not(.read-folds) .new-tag", { hasText: "New" }).count() === 1, "");
    check("the previous card is folded", await card(desk).locator("details.previous-card:not([open])").count() === 1, "");
    await shot(desk, "3-returned-desktop");

    // Suggestions.
    await card(desk).locator(".suggest-title button", { hasText: "Rename" }).click();
    await desk.waitForFunction(() => document.querySelector("#next .task-heading-text")?.textContent === "Reminder time zones", null, { timeout: 10e3 });
    check("Rename takes the suggested title and the band goes", await card(desk).locator(".suggest-title").count() === 0, "");

    // Live chat and Fresh session sit on the reply box, which holds at the screen's bottom.
    const onBox = await card(desk).locator(":scope > .composer .reply-keys > button").allTextContents();
    check("the reply box carries Live chat and Fresh session",
      onBox.includes("Live chat") && onBox.includes("Fresh session"), JSON.stringify(onBox));
    const reason = await card(desk).locator(":scope > .composer .suggest-session").innerText();
    check("the fresh session's reason stands above its button", reason.includes("about the build"), reason);
    await desk.evaluate(() => window.scrollTo(0, 0));
    const keyBox = await card(desk).locator(".live-chat-key").boundingBox();
    check("Live chat is on screen without scrolling", keyBox.y + keyBox.height <= desk.viewportSize().height, JSON.stringify(keyBox));
    await desk.screenshot({ path: path.join(SHOTS, "8-reply-box-desktop.png") });

    // Live chat.
    await card(desk).locator(".live-chat-key").click();
    const panel = desk.locator("aside.live-chat");
    await panel.locator("textarea").fill("Does it affect repeating reminders?");
    await panel.locator("button", { hasText: "Ask" }).click();
    await panel.locator(".chat-answer").waitFor({ timeout: 20e3 });
    await panel.locator("textarea").fill("half typed");
    await sleep(6000);
    check("a redraw keeps the words being typed", await panel.locator("textarea").inputValue() === "half typed", "");
    const state = await user("GET", "/api/state");
    check("the session has heard only the user's answer to the card", state.messages.every((each) => !each.text.includes("repeating reminders")), "");
    check("the reply box says the answer goes with it", await card(desk).locator(".pending-chats").count() === 1, "");
    const widths = await desk.evaluate(() => [document.querySelector("#next .next-card").getBoundingClientRect().right,
      document.querySelector("aside.live-chat").getBoundingClientRect().left]);
    check("the panel stands beside the card", widths[0] <= widths[1], JSON.stringify(widths));
    await desk.screenshot({ path: path.join(SHOTS, "4-live-chat-desktop.png") });
    await panel.locator("textarea").press("Escape");
    check("Escape closes the panel", await desk.locator("aside.live-chat").count() === 0, "");
    check("nothing scrolls sideways on desktop", await sideways(desk) <= 0, String(await sideways(desk)));

    // Phone.
    const phone = await open(390, 844, "dark");
    await card(phone).locator(".where-left").waitFor();
    check("nothing scrolls sideways on a phone", await sideways(phone) <= 0, String(await sideways(phone)));
    await shot(phone, "5-returned-phone");
    await phone.screenshot({ path: path.join(SHOTS, "9-reply-box-phone.png") });
    await card(phone).locator(".live-chat-key").click();
    const full = await phone.locator("aside.live-chat").boundingBox();
    check("live chat takes the phone's screen", full.width === 390 && full.x === 0, JSON.stringify(full));
    await phone.screenshot({ path: path.join(SHOTS, "6-live-chat-phone.png") });
    await phone.locator("aside.live-chat button[aria-label='Close live chat']").click();

    // Start fresh hands the card to a new session with the short brief.
    await card(desk).locator(":scope > .composer textarea").fill("Start with the repeating ones.");
    await desk.screenshot({ path: path.join(SHOTS, "10-reply-box-typed.png") });
    await card(desk).locator(".fresh-session-key").click();
    await desk.waitForFunction(async () => {
      const read = await (await fetch("/api/state")).json();
      return read.messages.some((each) => each.new_cwd && each.text.includes("Take over this task"));
    }, null, { timeout: 15e3 });
    const sent = (await user("GET", "/api/state")).messages.find((each) => each.new_cwd);
    check("Start fresh session sends a brief to a new session", sent.text.includes("convert the 312 existing ones")
      && sent.text.includes("repeating reminders"), sent.text);
    check("what the user typed goes with it, ahead of the brief", sent.text.startsWith("Start with the repeating ones."), sent.text);
    await desk.getByRole("button", { name: /Undo|Take back/ }).first().click();
    const replyBox = desk.locator('#next .next-card > .composer textarea[data-key]');
    await desk.waitForFunction(() => document.querySelector("#next .next-card > .composer textarea[data-key]")?.value, null, { timeout: 15e3 })
      .catch(() => {});
    check("Take back returns only the typed words", await replyBox.inputValue() === "Start with the repeating ones.", await replyBox.inputValue());

    // The new card again on a phone, once it is next.
    await user("POST", `/api/steps/${back.step.id}/dismiss`, {});
    await phone.reload();
    await card(phone).locator(".brief").waitFor({ timeout: 20e3 });
    await shot(phone, "7-new-phone");

    check("no page errors and no Content Security Policy errors", errors.length === 0, errors.join("; "));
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
