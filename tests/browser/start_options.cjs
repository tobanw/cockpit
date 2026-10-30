// The settings a new session starts with (SPEC SESSION-22, to-do 365). With Claude and Codex both on, checks:
// - the New session box shows the settings the session starts with in one line, Claude Opus 5.5 at high effort;
// - pressing it opens Agent, Model, Effort and Account, each marking its default;
// - picking Codex resets the model and effort to Codex's own defaults and drops the account;
// - the message Send makes names the agent, model and effort picked, and the line folds away with the draft;
// - a message to a running session shows no such line;
// - the Add dialog offers the same settings, and the item Add makes carries them;
// - at 1440 px light and 390 px dark the open settings fit with no sideways scroll, and there are no page errors.
//
// Starts serve_preview.py (this checkout's Cockpit on a copy of the live database, fake sessions; README.md says
// what it needs) with Codex turned on, and drives a headless Chromium. Prints one line per check and exits 1 when
// one failed. Screenshots go to the folder given as the first argument, when one is given.
//
// Usage, from the checkout: node tests/browser/start_options.cjs [screenshot folder]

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
  const shots = process.argv[2] || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const work = workFolder("cockpit-start-options-");
  fs.writeFileSync(path.join(work, "providers.json"), JSON.stringify(["claude", "codex"]));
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
    const errors = [];
    const open = async (options) => {
      const context = await browser.newContext(options);
      await context.setExtraHTTPHeaders({ cookie: `${info.name}=${info.value}` });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      const posted = [];
      page.on("response", (response) => {
        const request = response.request();
        if (request.method() === "POST" && /\/api\/(messages|items\/add)$/.test(new URL(request.url()).pathname)) {
          posted.push({ path: new URL(request.url()).pathname, body: request.postDataJSON(), status: response.status() });
        }
      });
      await page.goto(`${info.origin}/`);
      await page.waitForFunction(() => typeof ui !== "undefined" && ui.state);
      return { context, page, posted };
    };
    const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

    let { context, page, posted } = await open({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    await page.evaluate(() => startKeyboardSession());
    const area = page.locator('#work textarea[data-key="msg:new-session"]');
    await area.fill("Look into the slow page");
    const box = page.locator("#work .composer:has(textarea[data-key='msg:new-session'])");
    const summary = box.locator(".start-summary");
    await summary.waitFor();
    check("the New session box names what it starts with", (await summary.innerText()).trim() === "Claude Opus 5.5, high effort",
      await summary.innerText());
    await summary.click();
    const labels = await box.locator(".start-pick > span").allInnerTexts();
    check("pressed, it offers Agent, Model, Effort and Account", JSON.stringify(labels) === '["Agent","Model","Effort","Account"]',
      JSON.stringify(labels));
    const marked = await box.locator(".start-pick select").evaluateAll((selects) =>
      selects.map((select) => select.selectedOptions[0].textContent));
    check("each starts on its default", JSON.stringify(marked) === '["Claude (default)","Opus 5.5 (default)","high (default)","Automatic: week ending soonest first"]',
      JSON.stringify(marked));
    if (shots) await page.screenshot({ path: path.join(shots, "new-session-claude-1440-light.png") });

    await box.locator('select[data-key="msg:new-session:provider"]').selectOption("codex");
    const codex = await box.locator(".start-pick select").evaluateAll((selects) =>
      selects.map((select) => `${select.dataset.key.split(":").pop()}=${select.value}`));
    check("picking Codex resets the model and effort and drops the account",
      JSON.stringify(codex) === '["provider=codex","model=gpt-6.1-sol","effort=high"]', JSON.stringify(codex));
    check("focus stays on the agent choice", await page.evaluate(() => document.activeElement.dataset.key === "msg:new-session:provider"),
      "focus moved");
    await box.locator('select[data-key="msg:new-session:model"]').selectOption("gpt-6.1-terra");
    await box.locator('select[data-key="msg:new-session:effort"]').selectOption("xhigh");
    check("the line follows the picks", (await summary.innerText()).trim() === "Codex GPT-6.1 Terra, xhigh effort", await summary.innerText());
    check("no sideways scroll at 1440 px", (await wide(page)) <= 0, `${await wide(page)} px`);
    if (shots) await page.screenshot({ path: path.join(shots, "new-session-codex-1440-light.png") });

    await box.locator("button[aria-label='Send']").click();
    await page.waitForFunction(() => !document.querySelector('#work textarea[data-key="msg:new-session"]')?.value, null, { timeout: 5000 })
      .catch(() => {});
    for (let waited = 0; waited < 50 && !posted.some((entry) => entry.path === "/api/messages"); waited += 1) await sleep(100);
    const sent = posted.find((entry) => entry.path === "/api/messages");
    check("Cockpit takes the message", sent && sent.status === 200, JSON.stringify(sent && sent.status));
    const target = sent && sent.body.target;
    check("Send names the agent, model and effort picked",
      target && target.new_cwd && target.provider === "codex" && target.model === "gpt-6.1-terra" && target.effort === "xhigh"
        && target.account === null, JSON.stringify(sent && sent.body));
    check("the picks are cleared once sent", await page.evaluate(() => !ui.starts.has("msg:new-session") && !ui.startsOpen.has("msg:new-session")),
      "still set");

    // A running session's box has no start line.
    await page.evaluate(() => {
      const running = (ui.state.sessions || []).find((session) => session.alive);
      if (running) { ui.expanded.add(`msg:session:${running.session_id}`); render(false); }
    });
    const hidden = await page.evaluate(() => [...document.querySelectorAll(".composer .start-options")]
      .filter((holder) => !holder.closest(".composer").querySelector('textarea[data-key="msg:new-session"]'))
      .every((holder) => holder.hidden || !holder.offsetParent));
    check("a box that writes to a running session shows no start line", hidden, "a start line shows");

    // Picks set back to the defaults name the agent, so Cockpit starts at the defaults rather than the item's picks from Add.
    await page.evaluate(() => startKeyboardSession());
    await area.fill("Back to the defaults");
    await summary.click();
    await box.locator('select[data-key="msg:new-session:account"]').selectOption({ index: 1 });
    await box.locator('select[data-key="msg:new-session:account"]').selectOption("");
    posted.length = 0;
    await box.locator("button[aria-label='Send']").click();
    for (let waited = 0; waited < 50 && !posted.some((entry) => entry.path === "/api/messages"); waited += 1) await sleep(100);
    const reset = posted.find((entry) => entry.path === "/api/messages");
    const resetTarget = reset && reset.body.target;
    check("picks set back to the defaults send the agent, so the item's picks from Add stay out",
      resetTarget && resetTarget.provider === "claude" && resetTarget.account === null && resetTarget.model === null,
      JSON.stringify(reset && reset.body));

    // The Add dialog.
    await page.locator(".sidebar-add").click();
    const addArea = page.locator('#add-box textarea[data-key="add:new"]');
    await addArea.waitFor();
    const addSummary = page.locator("#add-box .start-summary");
    check("Add offers the start line too", (await addSummary.innerText()).trim() === "Claude Opus 5.5, high effort", await addSummary.innerText());
    await addSummary.click();
    await page.locator('#add-box select[data-key="add:new:model"]').selectOption("claude-sonnet-5-5");
    await page.locator('#add-box select[data-key="add:new:effort"]').selectOption("low");
    await page.locator('#add-box select[data-key="add:new:account"]').selectOption({ index: 1 });
    const account = await page.locator('#add-box select[data-key="add:new:account"]').inputValue();
    if (shots) await page.screenshot({ path: path.join(shots, "add-1440-light.png") });
    await addArea.fill("Start options browser check");
    await addArea.press("Enter");
    await page.locator("#add-box").waitFor({ state: "hidden" });
    for (let waited = 0; waited < 50 && !posted.some((entry) => entry.path === "/api/items/add"); waited += 1) await sleep(100);
    const added = posted.find((entry) => entry.path === "/api/items/add");
    check("the item Add makes carries the picks",
      added && added.status === 200 && added.body.model === "claude-sonnet-5-5" && added.body.effort === "low" && added.body.account === account
        && added.body.provider === null, JSON.stringify(added && added.body));

    // A refused Add keeps its picks with its words, also after a reload.
    await page.route("**/api/items/add", (route) => route.fulfill({ status: 400, contentType: "application/json",
      body: JSON.stringify({ detail: "refused for the check" }) }));
    await page.locator(".sidebar-add").click();
    await addSummary.click();
    await page.locator('#add-box select[data-key="add:new:model"]').selectOption("claude-sonnet-5-5");
    await page.locator('#add-box select[data-key="add:new:effort"]').selectOption("low");
    await addArea.fill("Refused add");
    await addArea.press("Enter");
    await page.waitForFunction(() => ui.drafts.get("add:new") === "Refused add");
    await page.unroute("**/api/items/add");
    await page.reload();
    await page.waitForFunction(() => typeof ui !== "undefined" && ui.state);
    // The reload's notice of the refusal may cover the button.
    await page.evaluate(() => { if (!ui.adding) openAddBox(); });
    await addArea.waitFor();
    check("a refused Add keeps its picks after a reload", (await addSummary.innerText()).trim() === "Claude Sonnet 5.5, low effort",
      await addSummary.innerText());
    await page.keyboard.press("Escape");

    // Another tab that saves its drafts keeps this tab's picks.
    await page.evaluate(() => startKeyboardSession());
    await area.fill("Two tabs");
    await summary.click();
    await box.locator('select[data-key="msg:new-session:model"]').selectOption("claude-haiku-5-5");
    const other = await context.newPage();
    await other.goto(`${info.origin}/`);
    await other.waitForFunction(() => typeof ui !== "undefined" && ui.state);
    await other.evaluate(() => { ui.drafts.set("msg:new-session", "Two tabs, more"); saveDrafts(); });
    await page.waitForFunction(() => ui.drafts.get("msg:new-session") === "Two tabs, more");
    await other.evaluate(() => { ui.drafts.set("check:other", "words"); saveDrafts(); });
    await other.close();
    await page.reload();
    await page.waitForFunction(() => typeof ui !== "undefined" && ui.state);
    const kept = await page.evaluate(() => ui.starts.get("msg:new-session"));
    check("another tab's save keeps the picks", kept && kept.model === "claude-haiku-5-5", JSON.stringify(kept));

    // A send in another tab drops the picks in an idle tab, and in a tab where the user is in that box its line shows so.
    await page.evaluate(() => startKeyboardSession());
    await area.focus();
    const tab = async () => {
      const opened = await context.newPage();
      opened.on("pageerror", (error) => errors.push(error.message));
      await opened.goto(`${info.origin}/`);
      await opened.waitForFunction(() => typeof ui !== "undefined" && ui.state);
      return opened;
    };
    const idle = await tab();
    await idle.waitForFunction(() => ui.starts.get("msg:new-session")?.model === "claude-haiku-5-5");
    const sender = await tab();
    await sender.evaluate(() => takeDraft("msg:new-session"));
    await idle.waitForFunction(() => !ui.starts.has("msg:new-session")).catch(() => {});
    check("another tab's send drops the picks in an idle tab", await idle.evaluate(() => !ui.starts.has("msg:new-session")),
      "still there");
    await page.waitForFunction(() => !ui.starts.has("msg:new-session")).catch(() => {});
    const typed = await page.evaluate(() => ({
      line: document.querySelector("#work .start-summary")?.textContent.trim(), sends: startPicks("msg:new-session", null).model,
      focused: document.activeElement.dataset.key }));
    check("in the tab where the user types in that box, the line shows what Send would start, and focus stays",
      typed.line === "Claude Opus 5.5, high effort" && typed.sends === null && typed.focused === "msg:new-session", JSON.stringify(typed));

    // Another tab's switch to Codex takes the Account list away from under the user's focus; focus stays on the line.
    await summary.click();
    await box.locator('select[data-key="msg:new-session:account"]').focus();
    await sender.evaluate(() => {
      ui.starts.set("msg:new-session", { provider: "codex", model: null, effort: null, account: null });
      saveDrafts();
    });
    await page.waitForFunction(() => !document.querySelector('#work select[data-key="msg:new-session:account"]')).catch(() => {});
    const landed = await page.evaluate(() => ({ inLine: !!document.activeElement.closest("#work .start-options"),
      key: document.activeElement.dataset.key || document.activeElement.className }));
    check("when another tab's picks take away the focused list, focus moves to the line's first control", landed.inLine,
      JSON.stringify(landed));
    await sender.evaluate(() => { ui.starts.delete("msg:new-session"); saveDrafts(); });
    await page.waitForFunction(() => !ui.starts.has("msg:new-session"));

    // An open Add box shows the picks another tab made for it, and Add sends those, also with its summary focused;
    // a copy of a start line (a preview's) does not stop the redraw.
    await idle.evaluate(() => {
      openAddBox();
      document.querySelector("#add-box .start-summary").focus();
      document.body.append(document.querySelector("#add-box .start-options").cloneNode(true));
    });
    await sender.evaluate(() => {
      ui.starts.set("add:new", { provider: null, model: "claude-sonnet-5-5", effort: "low", account: null });
      saveDrafts();
    });
    const shown = idle.locator("#add-box .start-summary");
    await idle.waitForFunction(() => document.querySelector("#add-box .start-summary")?.textContent.includes("Sonnet")).catch(() => {});
    const sends = await idle.evaluate(() => ({ model: startPicks("add:new", null).model,
      focused: document.activeElement.classList.contains("start-summary") }));
    check("an open Add box shows another tab's picks, the ones Add sends, with focus kept",
      (await shown.innerText()).trim() === "Claude Sonnet 5.5, low effort" && sends.model === "claude-sonnet-5-5" && sends.focused,
      `${await shown.innerText()} / ${JSON.stringify(sends)}`);
    await sender.evaluate(() => { ui.starts.delete("add:new"); saveDrafts(); });
    await idle.waitForFunction(() => !ui.starts.has("add:new"));

    // A refusal this page receives while Add is open puts the refused picks back, and the open Add box shows them.
    const restored = await idle.evaluate(() => {
      putBack("add:new", "Refused words", null, { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh", account: null });
      return document.querySelector("#add-box .start-summary")?.textContent.trim();
    });
    check("a refusal received while Add is open shows the picks put back", restored === "Codex GPT-6.1 Terra, xhigh effort", restored);
    // Its words show in the open box too, and typing there keeps them.
    const addField = idle.locator('#add-box textarea[data-key="add:new"]');
    const shownWords = await addField.inputValue();
    await idle.evaluate(() => window.CockpitEditor ? window.CockpitEditor.end(document.querySelector('#add-box textarea[data-key="add:new"]'))
      : document.querySelector('#add-box textarea[data-key="add:new"]').focus());
    await idle.keyboard.type(" more");
    const typedDraft = await idle.evaluate(() => ui.drafts.get("add:new"));
    check("a refusal received while Add is open shows its words there, and typing keeps them",
      shownWords.includes("Refused words") && typedDraft.includes("Refused words"), JSON.stringify({ shownWords, typedDraft }));
    await addField.fill("");
    await idle.evaluate(() => { ui.starts.delete("add:new"); ui.drafts.delete("add:new"); saveDrafts(); });

    // An open Add box follows a change in what the setup offers: with Codex turned off, its Codex picks show as the
    // defaults Send now uses, and focus stays on the line.
    const followed = await idle.evaluate(() => {
      ui.starts.set("add:new", { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh", account: null });
      drawStartLines();
      const before = document.querySelector("#add-box .start-summary").textContent.trim();
      document.querySelector("#add-box .start-summary").focus();
      const codex = ui.state.session_options.codex;
      delete ui.state.session_options.codex;
      render(false);
      const after = document.querySelector("#add-box .start-summary").textContent.trim();
      const focused = document.activeElement.classList.contains("start-summary");
      ui.state.session_options.codex = codex;
      render(false);
      ui.starts.delete("add:new");
      return { before, after, focused };
    });
    check("an open Add box redraws when the setup stops offering its picks, with focus kept",
      followed.before === "Codex GPT-6.1 Terra, xhigh effort" && followed.after === "Opus 5.5, high effort" && followed.focused,
      JSON.stringify(followed));

    // Picks put back for an agent no longer enabled count as the defaults: the line shows them, Add sends them, and
    // the refused words still come back.
    const disabled = await idle.evaluate(() => {
      delete ui.state.session_options.codex;
      document.querySelector("#add-box .start-summary").focus();
      let thrown = null;
      try {
        putBack("add:new", "Words for a disabled agent", null, { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh", account: null });
      } catch (error) { thrown = error.message; }
      return { thrown, words: ui.drafts.get("add:new"), sends: startPicks("add:new", null),
        line: document.querySelector("#add-box .start-summary")?.textContent.trim() };
    });
    check("picks for an agent no longer enabled count as the defaults, and the refused words still come back",
      disabled.thrown === null && (disabled.words || "").includes("Words for a disabled agent")
        && Object.values(disabled.sends).every((value) => value === null) && disabled.line === "Opus 5.5, high effort",
      JSON.stringify(disabled));
    await idle.evaluate(() => { ui.starts.delete("add:new"); ui.drafts.delete("add:new"); saveDrafts(); });
    await idle.close();
    await sender.close();

    // A send a closed page left, refused on another page, puts its picks back with its words.
    await page.evaluate(() => {
      const key = "msg:new-session";
      localStorage.setItem("cockpit.drafts", "[]");
      localStorage.setItem("cockpit.draft-starts", "[]");
      localStorage.setItem("cockpit.outbox.start-test", JSON.stringify({
        path: "/api/messages", method: "POST", headers: {}, body: "{}", tryMs: 30000,
        words: { store: "cockpit.drafts", targets: "cockpit.draft-targets", starts: "cockpit.draft-starts", key, text: "Left words",
                 choice: null, picks: { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh", account: null } },
        // Older than a day: the page that takes it reports it as not sent without sending it.
        at: Date.now() - 2 * 24 * 3600e3, n: 0, page: "closed-page",
      }));
    });
    await page.goto(`${info.origin}/spec`);
    await page.waitForFunction(() => (localStorage.getItem("cockpit.drafts") || "").includes("Left words"));
    const leftPicks = await page.evaluate(() => new Map(JSON.parse(localStorage.getItem("cockpit.draft-starts") || "[]")).get("msg:new-session"));
    check("a send refused on another page puts its picks back", leftPicks && leftPicks.model === "gpt-6.1-terra"
      && leftPicks.effort === "xhigh", JSON.stringify(leftPicks));
    await context.close();

    // A phone in the dark.
    ({ context, page, posted } = await open({ viewport: { width: 390, height: 844 }, colorScheme: "dark" }));
    await page.evaluate(() => startKeyboardSession());
    await page.locator('#work textarea[data-key="msg:new-session"]').fill("Phone check");
    await page.locator("#work .start-summary").click();
    await sleep(200);
    const fits = await page.evaluate(() => [...document.querySelectorAll("#work .start-pick select")]
      .every((select) => select.getBoundingClientRect().right <= window.innerWidth));
    check("at 390 px the open settings fit", fits && (await wide(page)) <= 0, `${await wide(page)} px`);
    const font = await page.$eval("#work .start-pick select", (select) => getComputedStyle(select).fontSize);
    check("at 390 px the lists use 16 px text, so the phone does not zoom", font === "16px", font);
    await page.locator("#work .start-picks").scrollIntoViewIfNeeded();
    if (shots) await page.screenshot({ path: path.join(shots, "new-session-390-dark.png"), fullPage: false });
    await context.close();

    check("no page errors", errors.length === 0, errors.join(" | "));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  const failed = results.filter((result) => !result.ok).length;
  console.error(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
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
