// Records the Cockpit demo video against serve_demo.py.
// Usage: node scripts/demo-video/record.cjs <work-dir> <out-dir> [--shots] [--only name,name]
// Writes <out-dir>/frames/*.jpg with frames.json (the page at 1600x900, and when each frame was drawn) and
// <out-dir>/subs.json (the captions in order, null where one ends with no next one); make_video.py turns them into
// the mp4. Run it through take.sh, which starts serve_demo.py first.
// --shots also saves a screenshot at the end of each scene, for checking the script without watching.
"use strict";
const fs = require("fs");
const path = require("path");
const PW = path.join(require("os").homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(require("os").homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const { chromium } = require(PW);

const W = 1600;
const H = 900;
const TOKEN = "t".repeat(40);
const [work, out, ...flags] = process.argv.slice(2);
const SHOTS = flags.includes("--shots");
const onlyAt = flags.indexOf("--only");
const ONLY = onlyAt >= 0 ? flags[onlyAt + 1].split(",") : null;
const rt = JSON.parse(fs.readFileSync(path.join(work, "runtime.json")));
fs.mkdirSync(out, { recursive: true });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
let t0 = 0;
const subs = [];

// Each say() starts a caption (or, with null, ends the last one) and flips the corner marker; subs.json lists them in
// order, so the n-th flip in the video is the n-th entry.
function say(text) {
  subs.push(text);
  const n = subs.length;
  page.evaluate((n) => window.__demo.mark(n), n).catch((e) => console.log("mark failed", e.message));
}

async function agent(method, url, body, as = "demo") {
  const response = await fetch(rt.origin + url, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-cockpit-as": as, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${url}: ${await response.text()}`);
  return response.json();
}

async function box(target) {
  // The page redraws its lists every few seconds, which can detach the element between two calls: try again.
  const loc = typeof target === "string" ? page.locator(target).first() : target;
  for (let attempt = 0; ; attempt++) {
    try {
      await loc.waitFor({ state: "visible", timeout: 15000 });
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
      const b = await loc.boundingBox({ timeout: 3000 });
      if (b) return b;
    } catch (error) {
      if (attempt >= 4) throw error;
    }
    await wait(150);
  }
}

async function moveTo(target, ms = 700, dx = 0.5, dy = 0.5) {
  const started = Date.now();
  const b = await box(target);
  if (process.env.DEMO_TIME) console.log("  box", Date.now() - started, "ms");
  const x = b.x + b.width * dx;
  const y = b.y + b.height * dy;
  const found = Date.now();
  await page.evaluate(([x, y, ms]) => window.__demo.move(x, y, ms), [x, y, ms]);
  const moved = Date.now();
  await page.mouse.move(x, y);
  if (process.env.DEMO_TIME) console.log("  move", ms, "->", moved - found, "mouse", Date.now() - moved, "ms");
  return { x, y };
}

async function click(target, ms = 700, pause = 250) {
  const { x, y } = await moveTo(target, ms);
  await wait(pause);
  await page.evaluate(() => window.__demo.ring());
  await page.mouse.click(x, y);
}

async function spot(target, pad = 6) {
  const started = Date.now();
  const b = target ? await box(target) : null;
  const found = Date.now();
  await page.evaluate(([b, pad]) => window.__demo.spot(b, pad), [b, pad]);
  if (process.env.DEMO_TIME) console.log("  spot", found - started, Date.now() - found, "ms");
}

async function type(text, delay = 28) {
  await page.keyboard.type(text, { delay });
}

async function shot(name) {
  if (SHOTS) await page.screenshot({ path: path.join(out, `${name}.png`) });
}

const sideRow = (title) => page.locator("#sidebar .side-row", { hasText: title });

// Each scene: a name and what it does. Captions stay up until the next say().
const SCENES = [
  ["title", async () => {
    await page.evaluate(() => window.__demo.card("Cockpit", "What's new since v1 · 23 Oct to 2 Nov"));
    await page.evaluate(() => window.__demo.hideCursor(true));
    await wait(3200);
    await page.evaluate(() => window.__demo.card(null));
    await page.evaluate(() => { window.__demo.hideCursor(false); window.__demo.jump(900, 520); });
    await wait(700);
  }],
  ["list", async () => {
    say("All your work in one list: Inbox needs you, Busy is agents at work, Waiting is on others.");
    await spot("#sidebar .sidebar-group.queue", 2);
    await wait(2600);
    await click("#sidebar .sidebar-group.busy > summary");
    await wait(500);
    await spot("#sidebar .sidebar-group.busy", 2);
    await wait(1400);
    await click("#sidebar .sidebar-group.waiting > summary");
    await wait(500);
    await spot("#sidebar .sidebar-group.waiting", 2);
    say("Busy rows pulse while an agent works. Waiting splits by what the work waits for.");
    await wait(1200);
    await spot(null);
    await moveTo(sideRow("Final Judge bench"));
    await wait(1800);
    await moveTo(sideRow("Ranking tweak"));
    await wait(1500);
    await shot("list");
  }],
  ["card", async () => {
    await click(sideRow("Speed up dating pool"));
    say("Each step leads with the task name and one short line: what happened, then your decision.");
    await wait(600);
    await spot("#next .task-heading, #next .ask", 8);
    await spot("#next .short-line", 8);
    await wait(3400);
    await spot("#next .composer", 4);
    say("The reply box says what kind of answer the agent expects.");
    await wait(2800);
    await spot(null);
    await shot("card");
  }],
  ["draft", async () => {
    await click("#next .composer textarea");
    await type("Looks good. Also post it in the release thread");
    say("Words you haven't sent are kept and marked, on the card and with a pencil in the list.");
    await wait(600);
    await spot(sideRow("Speed up dating pool"), 2);
    await wait(2600);
    await spot(null);
    await shot("draft");
  }],
  ["send", async () => {
    say("Send hands the step to its agent. The next one is already waiting underneath, with Undo for a moment.");
    await click("#next .composer .send");
    await wait(500);
    await shot("send-0");
    const undo = page.locator("#sidebar").getByText("Undo", { exact: true }).first();
    if (await undo.isVisible().catch(() => false)) await moveTo(undo, 900);
    else console.log("no Undo visible after Send");
    await wait(2400);
    await shot("send");
  }],
  ["page", async () => {
    await click(sideRow("Compare photo models"));
    await wait(700);
    say("Results come as pages that slide in beside the step.");
    await click(page.locator("#next .body a", { hasText: "bench page" }));
    await wait(2400);
    await shot("page-open");
    // The page's own HTML sits in a frame inside Cockpit's page viewer (and a preloaded copy may sit hidden): the
    // option to press is the one on screen, in whichever frame holds it.
    let pick = null;
    for (const frame of page.frames()) {
      const option = frame.locator("label.opt").first();
      if (await option.isVisible().catch(() => false)) pick = option;
    }
    if (!pick) throw new Error(`no visible option; frames: ${page.frames().map((f) => f.url()).join(" ")}`);
    say("Choose right on the page: your pick reaches the agent with your answer.");
    await click(pick, 900);
    await wait(2600);
    await shot("page-pick");
  }],
  ["done", async () => {
    say("Task done closes the task with a little send-off, and Finished this week counts it.");
    await click("#next .task-done", 900, 400);
    await wait(1600);
    await moveTo("#sidebar .sidebar-group.done > summary", 900);
    await wait(1800);
    await shot("done");
  }],
  ["command", async () => {
    await click(sideRow("Nightly export failing"));
    await wait(600);
    say("A command to run comes explained part by part. Run starts it as you and sends the output back.");
    await spot("#next .step-run", 6);
    await wait(3000);
    await moveTo(page.locator("#next .step-run button.primary", { hasText: "Run" }), 900);
    await wait(1800);
    await spot(null);
    await shot("command");
  }],
  ["blocked", async () => {
    await agent("POST", "/api/permissions/requests", {
      kind: "asked", session_id: "a0000000-0000-4000-8000-000000000004", cwd: "/home/demo/judge", tool_name: "Bash",
      tool_input: { command: "gsutil -m cp -r gs://bench-results/fj-v6 ./results && python score.py --pairs 400",
        description: "Copy the bench results and score them" },
      tool_use_id: "", reason: "",
    }, "judge-bench");
    await page.locator("#sidebar .warn-row").first().waitFor({ state: "visible", timeout: 15000 });
    say("When an agent waits for your permission, a red row pulses at the top of the list.");
    await spot("#sidebar .warn-row", 2);
    await wait(2400);
    await spot(null);
    await click(page.locator("#sidebar .warn-row .side-row, #sidebar .warn-row button").first());
    await wait(900);
    say("Its card says what the call does and why, shows the command, and offers Run or Deny.");
    await wait(1200);
    await moveTo(page.locator("#next button", { hasText: /^Run/ }).first(), 900);
    await wait(2200);
    await shot("blocked");
  }],
  ["add", async () => {
    say("Add a to-do with the plus. Pick the model, effort and account for its session.");
    await click(page.locator(".rail-actions button").last());
    await wait(500);
    await type("Draft the handover doc for the ranking work", 28);
    await wait(300);
    await click("#add-box [data-menu='start:add:new:model'] > summary", 700);
    await wait(1100);
    await page.keyboard.press("Escape");
    await wait(300);
    await click("#add-box .add-ways > summary", 900);
    say("The arrow offers Fire and forget: the agent closes it itself and comes back only if it needs you.");
    await wait(2800);
    await page.keyboard.press("Escape");
    await wait(300);
    await click("#add-box .add-split .send", 800);
    say("It lands in Busy, lit up, with Undo.");
    await wait(2800);
    await shot("add");
  }],
  ["search", async () => {
    say("Ctrl+K jumps to anything.");
    await page.keyboard.press("Control+k");
    await wait(500);
    await type("offsite", 70);
    await wait(1400);
    await page.keyboard.press("Enter");
    await wait(1400);
    await shot("search");
  }],
  ["foot", async () => {
    say("At the foot: each account's weekly usage, and a lamp for the devbox's load.");
    await spot(".rail-foot", 4);
    await moveTo(".rail-foot .usage, #usage", 900, 0.2);
    await wait(3000);
    await spot(null);
    await shot("foot");
  }],
  ["end", async () => {
    say(null);
    await page.evaluate(() => window.__demo.hideCursor(true));
    await page.evaluate(() => window.__demo.card("Cockpit", "About 770 changes since v1", [
      "Inbox, Busy and Waiting", "Pages beside steps, with choices", "Commands explained part by part",
      "Blocked calls you can run or deny", "Add with model, effort and account",
    ]));
    await wait(4500);
  }],
];

// Playwright's own recorder encodes VP8 while the page runs, and on a busy machine the page then waits on it. The
// screencast's JPEG frames go straight to disk instead, with the compositor's time of each, and make_video.py
// assembles them.
async function screencast() {
  const dir = path.join(out, "frames");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const cdp = await page.context().newCDPSession(page);
  const list = [];
  const writes = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const name = `${String(list.length).padStart(6, "0")}.jpg`;
    list.push({ name, t: metadata.timestamp });
    writes.push(fs.promises.writeFile(path.join(dir, name), Buffer.from(data, "base64")));
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 90, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  return {
    async stop() {
      await cdp.send("Page.stopScreencast");
      await Promise.all(writes);
      fs.writeFileSync(path.join(out, "frames.json"), JSON.stringify(list));
      console.log("frames", list.length, "over", (list.at(-1).t - list[0].t).toFixed(1), "s");
    },
  };
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ["--force-color-profile=srgb"] });
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    // Cockpit's Content Security Policy refuses inline styles, which the overlay's stylesheet is.
    bypassCSP: true,
    extraHTTPHeaders: { cookie: rt.cookie },
  });
  await context.addInitScript({ path: path.join(__dirname, "overlay.js") });
  page = await context.newPage();
  t0 = Date.now();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  if (process.env.DEMO_TIME) {
    await context.addInitScript(() => { window.__demoDebug = true; });
    page.on("console", (m) => m.text().startsWith("lift") && console.log(Date.now() - t0, m.text()));
  }
  await page.goto(rt.origin + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await wait(800);
  const frames = SHOTS ? null : await screencast();
  for (const [name, run] of SCENES) {
    if (ONLY && !ONLY.includes(name)) continue;
    console.log("scene", name, Date.now() - t0);
    await run();
  }
  say(null);
  await wait(800);
  if (frames) await frames.stop();
  await context.close();
  fs.writeFileSync(path.join(out, "subs.json"), JSON.stringify(subs, null, 1));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
