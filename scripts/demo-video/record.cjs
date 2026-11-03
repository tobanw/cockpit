// Records the Cockpit demo video against serve_demo.py.
// Usage: node scripts/demo-video/record.cjs <work-dir> <out-dir> [--shots] [--only name,name]
// Writes <out-dir>/frames/*.jpg with frames.json (the page as a 1152x648 screen drawn at 2560x1440, and when each
// frame was drawn), events.json (each camera move and caption, with its time) and captions/*.png; make_video.py
// turns them into the mp4. Run it through take.sh, which starts serve_demo.py first.
// --shots saves a screenshot at the end of each scene instead, for checking the script without watching.
"use strict";
const fs = require("fs");
const path = require("path");
const PW = path.join(require("os").homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright");
const CHROMIUM = path.join(require("os").homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const { chromium } = require(PW);

// A small laptop screen, so the interface is large in the video; drawn at 2560 wide so make_video.py can zoom in
// and stay sharp.
const W = 1152;
const H = 648;
const DRAWN_W = 2560;
const TOKEN = "t".repeat(40);
const [work, out, ...flags] = process.argv.slice(2);
const SHOTS = flags.includes("--shots");
const onlyAt = flags.indexOf("--only");
const ONLY = onlyAt >= 0 ? flags[onlyAt + 1].split(",") : null;
const rt = JSON.parse(fs.readFileSync(path.join(work, "runtime.json")));
fs.mkdirSync(out, { recursive: true });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
const events = [];
const log = (event) => events.push({ t: Date.now() / 1000, ...event });

// A caption at the bottom of the video from now until the next say(); null ends it.
function say(text) {
  log({ kind: "say", text });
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

// The share of the video's height kept clear at the bottom for the caption: the camera frames its targets above it.
const BAND = 0.21;

// Points the camera at the targets (selectors, locators or {x, y, width, height}), framed 16:9 with some margin, the
// targets above the caption band, and zoomed in at most `most` times; null frames the whole screen. The frame stays
// on the screen where it can; where it can't (the whole screen, or a target at the screen's bottom edge), it reaches
// past the edge and make_video.py fills the rest with a plain background. make_video.py glides there over ms.
async function cam(targets, { pad = 24, most = 2.2, ms = 900 } = {}) {
  let x0 = 0, y0 = 0, x1 = W, y1 = H;
  if (targets) {
    const boxes = [];
    for (const target of [targets].flat()) boxes.push(target.width ? target : await box(target));
    x0 = Math.min(...boxes.map((b) => b.x)) - pad;
    y0 = Math.min(...boxes.map((b) => b.y)) - pad;
    x1 = Math.max(...boxes.map((b) => b.x + b.width)) + pad;
    y1 = Math.max(...boxes.map((b) => b.y + b.height)) + pad;
  }
  const h = Math.max((y1 - y0) / (1 - BAND), (x1 - x0) * H / W, H / most);
  const w = h * W / H;
  let x = (x0 + x1) / 2 - w / 2;
  if (w <= W) x = Math.max(0, Math.min(W - w, x));
  let y = y0 - ((1 - BAND) * h - (y1 - y0)) / 2;
  if (h <= H) y = Math.max(0, Math.min(H - h, y));
  y = Math.min(y0, Math.max(y1 - (1 - BAND) * h, y));
  log({ kind: "cam", x, y, w, h, ms });
}

// The whole screen edge to edge, with no room for a caption: for the title cards.
function camScreen(ms) {
  log({ kind: "cam", x: 0, y: 0, w: W, h: H, ms });
}

async function moveTo(target, ms = 700, dx = 0.5, dy = 0.5) {
  const b = await box(target);
  const x = b.x + b.width * dx;
  const y = b.y + b.height * dy;
  await page.evaluate(([x, y, ms]) => window.__demo.move(x, y, ms), [x, y, ms]);
  await page.mouse.move(x, y);
  return { x, y };
}

async function click(target, ms = 700, pause = 250) {
  const { x, y } = await moveTo(target, ms);
  await wait(pause);
  await page.evaluate(() => window.__demo.ring());
  log({ kind: "click", x: x / W });
  await page.mouse.click(x, y);
}

async function spot(target, pad = 6) {
  const b = target ? await box(target) : null;
  await page.evaluate(([b, pad]) => window.__demo.spot(b, pad), [b, pad]);
}

const demo = (fn, ...args) => {
  if (fn === "card") log({ kind: "card", on: Boolean(args[0]) });
  return page.evaluate(([fn, args]) => window.__demo[fn](...args), [fn, args]);
};

async function type(text, delay = 30) {
  log({ kind: "type", keys: text.length, delay });
  await page.keyboard.type(text, { delay });
}

async function shot(name) {
  if (SHOTS) await page.screenshot({ path: path.join(out, `${name}.png`) });
}

const sideRow = (title) => page.locator("#sidebar .side-row", { hasText: title });
const group = (key) => `#sidebar .sidebar-group.${key}`;

// Each scene: a name and what it does. Captions stay up until the next say().
const SCENES = [
  ["title", async () => {
    await demo("hideCursor", true);
    await demo("card", "Cockpit", "Many agents. One decision at a time.");
    await wait(3400);
    await demo("card", null);
    await demo("hideCursor", false);
    await demo("jump", 760, 470);
    await cam(null, { ms: 900 });
    await wait(900);
  }],
  ["focus", async () => {
    say("Your agents work in the background.\nYou see one decision at a time.");
    await wait(3600);
    await cam(group("queue"), { pad: 20 });
    await spot(group("queue"), 2);
    say("The Inbox holds only what needs you,\nmost important first.");
    await wait(3600);
    await spot(null);
    await shot("focus");
  }],
  ["step", async () => {
    await cam(["#next .task-heading", "#next .short-line"], { pad: 40, most: 1.8 });
    say("Each step comes prepared:\nwhat happened, and what to decide.");
    await moveTo("#next .short-line", 900, 0.8);
    await wait(3400);
    const plain = ["#next .prose", "#next .details", "#next .answers"];
    await cam(plain, { pad: 24 });
    say("In plain words.\nDetails stay folded until you want them.");
    await wait(1600);
    await click("#next .details summary", 800);
    await wait(200);
    await cam(plain, { pad: 24, ms: 600 });
    await wait(2400);
    await click("#next .details summary", 600);
    await wait(200);
    await cam(plain, { pad: 24, ms: 600 });
    await wait(500);
    await shot("step");
  }],
  ["answer", async () => {
    await cam(["#next .answers", "#next .composer"], { pad: 30 });
    say("Answer with one press, or a line.");
    await click("#next .composer textarea", 800);
    await type("Looks good. Post it in the release thread too");
    await wait(900);
    await cam(null, { ms: 1100 });
    say("Send, and the agent takes it from there.\nThe next step is already up.");
    await click("#next .composer .send", 700);
    await wait(3400);
    await shot("answer");
  }],
  ["page", async () => {
    await cam(["#next .task-heading", "#next .prose"], { pad: 30 });
    say("Results open as a page beside the step.");
    await wait(1200);
    await click(page.locator("#next .prose a", { hasText: "bench page" }), 800);
    await wait(800);
    await cam(null, { ms: 1000 });
    await wait(1800);
    // The page's own HTML sits in a frame inside Cockpit's page viewer (and a preloaded copy may sit hidden): the
    // option to press is the one on screen, in whichever frame holds it.
    let pick = null;
    for (const frame of page.frames()) {
      const option = frame.locator("label.opt").first();
      if (await option.isVisible().catch(() => false)) pick = option;
    }
    if (!pick) throw new Error(`no visible option; frames: ${page.frames().map((f) => f.url()).join(" ")}`);
    const choice = await box(pick);
    await cam({ ...choice, y: choice.y - 70, height: choice.height + 150 }, { pad: 30 });
    say("Choose right on the page.\nYour pick goes with your answer.");
    await wait(900);
    await click(pick, 900);
    await wait(2600);
    await shot("page");
  }],
  ["done", async () => {
    await cam(null, { ms: 900 });
    await wait(900);
    // The result page is still open beside the step, in the sidebar's place.
    await cam(["#next .task-heading", "#next .task-done"], { pad: 30 });
    say("Done? One press closes the task.");
    await moveTo("#next .task-done", 900);
    await wait(1400);
    await click("#next .task-done", 300, 200);
    await wait(600);
    await cam(null, { ms: 900 });
    await wait(2200);
    await shot("done");
  }],
  ["command", async () => {
    await cam(null, { ms: 800 });
    await click(sideRow("Nightly export failing"), 800);
    await wait(700);
    await cam("#next .step-run", { pad: 20 });
    say("Commands come explained, part by part.");
    await spot("#next .step-run", 6);
    await wait(3200);
    say("Run starts it for you\nand sends the output back.");
    await moveTo(page.locator("#next .step-run button.primary", { hasText: "Run" }), 900);
    await wait(2600);
    await spot(null);
    await shot("command");
  }],
  ["blocked", async () => {
    await cam(null, { ms: 800 });
    await agent("POST", "/api/permissions/requests", {
      kind: "asked", session_id: "a0000000-0000-4000-8000-000000000004", cwd: "/home/demo/judge", tool_name: "Bash",
      tool_input: { command: "gsutil -m cp -r gs://bench-results/fj-v6 ./results && python score.py --pairs 400",
        description: "Copy the bench results and score them" },
      tool_use_id: "", reason: "",
    }, "judge-bench");
    await page.locator("#sidebar .warn-row").first().waitFor({ state: "visible", timeout: 15000 });
    await cam(group("queue"), { pad: 20 });
    say("An agent needs your permission?\nIt shows up the moment it asks.");
    await spot("#sidebar .warn-row", 2);
    await wait(3000);
    await spot(null);
    await click(page.locator("#sidebar .warn-row .side-row, #sidebar .warn-row button").first());
    await wait(1200);
    await cam("#next .blocked-card", { pad: 20 });
    say("What it does, in plain words.\nRun it or deny it.");
    await wait(1200);
    await moveTo(page.locator("#next button", { hasText: /^Run/ }).first(), 900);
    await wait(2600);
    await shot("blocked");
  }],
  ["overview", async () => {
    await cam([group("queue"), group("done")], { pad: 20 });
    say("Want the bigger picture?\nIt's one click away.");
    await wait(1600);
    await click(`${group("busy")} > summary`, 800);
    await wait(500);
    await cam([group("busy")], { pad: 20 });
    await spot(group("busy"), 2);
    say("Busy: agents at work right now.");
    await wait(2600);
    await click(`${group("waiting")} > summary`, 800);
    await wait(500);
    await cam([group("waiting")], { pad: 20 });
    await spot(group("waiting"), 2);
    say("Waiting: what each task waits for,\nlike a review or a release.");
    await wait(1000);
    await spot(null);
    await demo("tips", true);
    await moveTo(sideRow("Ranking tweak"), 800, 0.3);
    await wait(2600);
    await moveTo(sideRow("Release notes"), 700, 0.3);
    await wait(1800);
    await demo("tips", false);
    say("Fold it away, and it's just your Inbox again.");
    await click(`${group("waiting")} > summary`, 800);
    await wait(400);
    await click(`${group("busy")} > summary`, 700);
    await wait(300);
    await cam([group("queue"), group("done")], { pad: 20 });
    await wait(2200);
    await shot("overview");
  }],
  ["add", async () => {
    await cam(null, { ms: 800 });
    await click(page.locator(".rail-actions button").last(), 800);
    await wait(500);
    // Room under the box for the model menu.
    const added = await box("#add-box .add-inner");
    await cam({ ...added, height: added.height + 130 }, { pad: 24 });
    say("Something new? Type it, pick the model,\nand an agent starts on it.");
    await type("Draft the handover doc for the ranking work");
    await wait(300);
    await click("#add-box [data-menu='start:add:new:model'] > summary", 700);
    await wait(1500);
    log({ kind: "key" });
    await page.keyboard.press("Escape");
    await wait(300);
    await click("#add-box .add-split .send", 800);
    await wait(500);
    await cam(null, { ms: 900 });
    await wait(2200);
    await shot("add");
  }],
  ["search", async () => {
    log({ kind: "key" });
    await page.keyboard.press("Control+k");
    await wait(300);
    await cam("dialog.command-dialog", { pad: 16 });
    say("Ctrl+K finds anything.");
    await wait(600);
    await type("offsite", 90);
    await wait(1600);
    log({ kind: "key" });
    await page.keyboard.press("Enter");
    await wait(400);
    await cam(null, { ms: 900 });
    await wait(1600);
    await shot("search");
  }],
  ["foot", async () => {
    // The sidebar's foot: the weekly-usage lanes, the devbox rack and gcloud's cloud, each with its own hover card.
    await demo("tips", true);
    await cam(["#usage .usage", ".gcloud-chip"], { pad: 20, most: 4 });
    say("Usage, devbox load and gcloud, always in view.");
    await wait(2600);
    // Each part: what to hover, the words its card holds, and the caption. The usage card is tall, so its shot is the
    // card's two accounts alone (its top two thirds); the others frame the part together with its card.
    const parts = [
      ["#usage .usage", "@example.com", "Each account's week at a glance. Hover for the numbers."],
      [".machine-lamp", "Devbox", "The devbox: processor, memory and disk."],
      [".gcloud-chip", "gcloud", "gcloud's sign-in, and how long it has left."],
    ];
    for (const [target, words, caption] of parts) {
      await moveTo(target, 700);
      await page.waitForFunction((words) => {
        const tip = document.querySelector(".tip");
        return tip && tip.getBoundingClientRect().height > 0 && tip.textContent.includes(words);
      }, words, { timeout: 5000 });
      await wait(400);
      const tip = await box(page.locator(".tip").first());
      const accounts = { x: tip.x, y: tip.y, width: tip.width, height: tip.height * 0.66 };
      await cam(target === "#usage .usage" ? [accounts] : [target, tip], { pad: 14, most: 3 });
      say(caption);
      await wait(3000);
    }
    await page.mouse.move(W * 0.7, H * 0.4);
    await demo("tips", false);
    await shot("foot");
  }],
  ["end", async () => {
    say(null);
    camScreen(900);
    await demo("hideCursor", true);
    await demo("card", "Cockpit", "One thing at a time. Everything else when you need it.");
    await wait(4200);
  }],
];

// The screencast's JPEG frames go straight to disk, with the compositor's time of each; make_video.py assembles them.
// (Playwright's own recorder encodes while the page runs, and on a busy machine the page then waits on it.)
async function screencast() {
  const dir = path.join(out, "frames");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const cdp = await page.context().newCDPSession(page);
  const list = [];
  const writes = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const name = `${String(list.length).padStart(6, "0")}.jpg`;
    list.push({ name, t: metadata.timestamp, got: Date.now() / 1000 });
    writes.push(fs.promises.writeFile(path.join(dir, name), Buffer.from(data, "base64")));
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: DRAWN_W, maxHeight: DRAWN_W * H / W,
    everyNthFrame: 1 });
  return {
    async stop() {
      await cdp.send("Page.stopScreencast");
      await Promise.all(writes);
      fs.writeFileSync(path.join(out, "frames.json"), JSON.stringify(list));
      const lags = list.map((f) => f.got - f.t).sort((a, b) => a - b);
      console.log("frames", list.length, "over", (list.at(-1).t - list[0].t).toFixed(1), "s; median lag",
        lags[lags.length >> 1].toFixed(3), "s");
    },
  };
}

// Each caption as a transparent PNG at the video's own size (1920 wide), in Cockpit's Inter.
async function drawCaptions(browser) {
  const dir = path.join(out, "captions");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const context = await browser.newContext({ viewport: { width: 1920, height: 400 }, bypassCSP: true });
  const p = await context.newPage();
  const font = Buffer.from(await (await fetch(`${rt.origin}/static/fonts/inter-latin-wght-normal.woff2`)).arrayBuffer());
  const texts = [...new Set(events.filter((e) => e.kind === "say" && e.text).map((e) => e.text))];
  for (const [at, text] of texts.entries()) {
    // The wrap's padding holds the shadow; make_video.py places the image counting it (SHADOW there).
    await p.setContent(`<!doctype html><style>
      @font-face { font-family: Inter; src: url("data:font/woff2;base64,${font.toString("base64")}") format("woff2"); font-weight: 100 900; }
      html, body { margin: 0; background: transparent; }
      .wrap { display: inline-block; padding: 24px; }
      .cap { font: 600 52px/1.2 Inter, sans-serif; letter-spacing: -.012em; color: #fff; text-align: center;
        background: rgba(30, 23, 18, .9); border-radius: 8px; padding: 18px 42px 20px; max-width: 1560px;
        box-shadow: 0 8px 26px rgba(0, 0, 0, .3); white-space: pre-line; }
    </style><div class="wrap"><div class="cap"></div></div>`);
    await p.locator(".cap").evaluate((el, text) => { el.textContent = text; }, text);
    await p.evaluate(() => document.fonts.ready);
    const name = `${String(at).padStart(2, "0")}.png`;
    await p.locator(".wrap").screenshot({ path: path.join(dir, name), omitBackground: true });
    for (const event of events) if (event.text === text) event.image = `captions/${name}`;
  }
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ["--force-color-profile=srgb"] });
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: DRAWN_W / W,
    // Cockpit's Content Security Policy refuses inline styles, which the overlay's stylesheet is.
    bypassCSP: true,
    extraHTTPHeaders: { cookie: rt.cookie },
  });
  await context.addInitScript({ path: path.join(__dirname, "overlay.js") });
  page = await context.newPage();
  const t0 = Date.now();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto(rt.origin + "/", { waitUntil: "load", timeout: 90000 });
  await page.locator("#sidebar .side-row").first().waitFor({ timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  await wait(800);
  const frames = SHOTS ? null : await screencast();
  for (const [name, run] of SCENES) {
    if (ONLY && !ONLY.includes(name)) continue;
    console.log("scene", name, Date.now() - t0);
    log({ kind: "scene", name });
    await run();
  }
  say(null);
  await wait(800);
  log({ kind: "end" });
  if (frames) await frames.stop();
  await context.close();
  await drawCaptions(browser);
  fs.writeFileSync(path.join(out, "events.json"), JSON.stringify(events, null, 1));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
