// Run with PLAYWRIGHT_MODULE=/path/to/node_modules/playwright node tests/browser/production_secrets.cjs.
// Uses the keyboard fixture's isolated database; never touches live work or real agents.
//
// CODEX-86: a blocked call that may read production secrets offers no Send as you, since the user's words would let
// the session make that read, and says why; so does a secrets read from gcloud's configured project, which can be
// production's; a card for another call offers it (PERM-13, 2026-10-30). The production read offers no rule either, while
// a list of production's secret names, which prints no value, gets a card like any other call (to-do 581); and a card shows a long call whole once opened, a shell command or
// another tool's input (a Write's content too, which its summary leaves out, even when empty, an Edit's replace_all, a NotebookEdit's edit_mode), and a shell call's options, since Allow lets the whole call run, a short call too
// when the heading is the call itself (the fix reviews of CODEX-86 and CODEX-87). Checked at desktop width in light mode and at phone
// width in dark mode.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { workFolder, screenshotRedrawn } = require("./work.cjs");
const { spawn, spawnSync } = require("node:child_process");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, "../..");
const work = workFolder("cockpit-prod-secrets-");
const python = path.join(root, ".venv/bin/python");
const server = spawn(python, [path.join(__dirname, "serve_keyboard.py"), work], {
  cwd: root, stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (data) => { serverLog += data; });
server.stderr.on("data", (data) => { serverLog += data; });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The fixture's session (tests/conftest.py) and agent token.
const SESSION_A = "11111111-1111-4111-8111-111111111111";
const AGENT = { authorization: `Bearer ${"t".repeat(40)}`, "x-cockpit-as": "secrets-test", "content-type": "application/json" };
const NOTE = "It may read the value of a production secret, which stays with you: Cockpit offers no rule or request for it.";
// The card's rule button, as its label reads in each state.
const RULE_BUTTON = /^(Add rule|Change rule|Retry)/;
const UNPINNED = "It reads secrets, and Cockpit cannot tell that each gcloud command names a dev or staging project";
let browser;

// Ages a refusal past the hold (permissions.HOLD_SECONDS) and stores Claude's explanation, as explain_next would have.
function explained(id) {
  const stamp = new Date(Date.now() - 120_000).toISOString().replace(/\.\d+Z$/, "Z");
  const explanation = JSON.stringify({ plain: "The session wants a database password.", sentence: "", moved_on: "", count: 1 });
  const script = "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); "
    + "c.execute('UPDATE permission_requests SET created_at = ?, last_at = ?, explanation = ? WHERE id = ?', "
    + "(sys.argv[2], sys.argv[2], sys.argv[3], int(sys.argv[4]))); c.commit()";
  const result = spawnSync(python, ["-c", script, path.join(work, "cockpit.db"), stamp, explanation, String(id)]);
  assert.equal(result.status, 0, String(result.stderr));
}

(async () => {
  const runtime = path.join(work, "runtime.json");
  for (let at = 0; !fs.existsSync(runtime); at++) {
    if (at > 100 || server.exitCode !== null) throw new Error(`Fixture failed: ${serverLog}`);
    await delay(100);
  }
  const { origin, cookie } = JSON.parse(fs.readFileSync(runtime, "utf8"));
  for (let at = 0; ; at++) {
    try { if ((await fetch(origin + "/healthz")).ok) break; } catch {}
    if (at > 50) throw new Error(`Fixture did not listen: ${serverLog}`);
    await delay(100);
  }
  const block = async (command, tool_name = "Bash", tool_input = { command }) => {
    const response = await fetch(origin + "/api/permissions/requests", {
      method: "POST", headers: AGENT,
      body: JSON.stringify({ kind: "denied", session_id: SESSION_A, cwd: work, tool_name, tool_input,
        tool_use_id: "", reason: "secrets test" }),
    });
    assert.equal(response.ok, true, await response.clone().text());
    const { id } = await response.json();
    explained(id);
    return id;
  };

  const executablePath = process.env.BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  for (const [width, height, colorScheme] of [[1280, 900, "light"], [390, 844, "dark"]]) {
    const secret = await block(`gcloud secrets versions access latest --secret=db-root --project=keeper-dating-prod # ${width}`);
    const plain = await block(`echo plain-${width}`);
    const names = await block(`gcloud secrets list --project=keeper-dating-prod --format=value(name) # ${width}`);
    const unpinned = await block(`gcloud secrets versions access latest --secret=db # ${width}`);
    const long = await block(`echo ${"y".repeat(5_000)} && echo end-of-call-${width}`);
    const comment = await block("", "mcp__claude_ai_Linear__save_comment",
      { issueId: "AI-1", body: `[Claude Code] by Claude\n${"y".repeat(5_000)} end-of-comment-${width}` });
    const write = await block("", "Write", { file_path: `${work}/review-${width}.py`, content: `${"z".repeat(5_000)} end-of-file-${width}` });
    const empty = await block("", "Write", { file_path: `${work}/empty-${width}.py`, content: "" });
    const every = await block("", "Edit", { file_path: `/tmp/true-${width}.txt`, old_string: "t", new_string: "r", replace_all: true });
    const notebook = await block("", "NotebookEdit", { notebook_path: `/tmp/code/insert-delete-pass-${width}.ipynb`, new_source: "pass",
      cell_id: "a", cell_type: "code", edit_mode: "delete" });
    const short = await block(`echo ${"x".repeat(600)} && git clean -fdx # end-of-short-${width}`);
    const unboxed = await block(`curl https://example.test/${width}`, "Bash",
      { command: `curl https://example.test/${width}`, dangerouslyDisableSandbox: true });
    const context = await browser.newContext({ extraHTTPHeaders: { Cookie: cookie }, viewport: { width, height }, colorScheme });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin + "/classic");
    // The top request shows as a card, the next ones as a line that opens it, the rest behind "+N more".
    const open = async (id) => {
      const shown = page.locator(`#blocked [data-request="${id}"]`);
      await page.locator("#blocked .blocked-card").first().waitFor();
      if (!(await shown.count())) await page.locator("#blocked").getByText(/^\+\d+ more$/).click();
      if (await shown.evaluate((el) => el.classList.contains("blocked-line"))) await shown.click();
      return page.locator(`#blocked .blocked-card[data-request="${id}"]`);
    };
    const card = await open(secret);
    await card.getByText(NOTE).waitFor();
    assert.equal(await card.getByRole("button", { name: "Send as you" }).count(), 0, `${width}: no Send as you`);
    assert.equal(await card.locator(".actions button", { hasText: RULE_BUTTON }).count(), 0, `${width}: no rule offered`);
    assert.equal(await card.locator(".rule-draft").count(), 0, `${width}: no rule editor`);
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(fits, true, `${width}: the card fits the page`);
    await screenshotRedrawn(card, { path: path.join(work, `secrets-${width}-${colorScheme}.png`) });
    const other = await open(plain);
    await other.getByRole("button", { name: "Send as you" }).waitFor();
    assert.equal(await other.getByText(NOTE).count(), 0, `${width}: another card has no note`);
    const namesCard = await open(names);
    await namesCard.locator(".actions button", { hasText: RULE_BUTTON }).waitFor();
    assert.equal(await namesCard.getByText(NOTE).count(), 0, `${width}: a list of names has no note`);
    await screenshotRedrawn(namesCard, { path: path.join(work, `names-${width}-${colorScheme}.png`) });
    const configured = await open(unpinned);
    await configured.getByText(UNPINNED).waitFor();
    assert.equal(await configured.getByRole("button", { name: "Send as you" }).count(), 0, `${width}: unpinned`);
    const longCard = await open(long);
    const call = longCard.locator("pre.call");
    assert.equal((await call.textContent()).includes(`end-of-call-${width}`), true, `${width}: the whole call is on the card`);
    await call.click();
    await longCard.locator("pre.call.expanded").waitFor();
    const fitsOpen = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(fitsOpen, true, `${width}: the opened call fits the page`);
    await screenshotRedrawn(longCard, { path: path.join(work, `long-${width}-${colorScheme}.png`) });
    // A call under the summary's 2,000 characters, with no description and no heading from Claude: the heading is
    // the call, which a phone clamps, so the card shows it whole too.
    const shortCard = await open(short);
    assert.equal((await shortCard.locator("pre.call").textContent()).includes(`end-of-short-${width}`), true, `${width}: a short call is on the card`);
    const commentCard = await open(comment);
    const input = commentCard.locator("pre.call");
    assert.equal((await input.textContent()).includes(`end-of-comment-${width}`), true, `${width}: the whole input is on the card`);
    const writeCard = await open(write);
    assert.equal((await writeCard.locator("pre.call").first().textContent()).includes(`end-of-file-${width}`), true, `${width}: a Write's content is on the card`);
    const emptyCard = await open(empty);
    assert.equal((await emptyCard.locator("pre.call").first().textContent()).includes('"content":""'), true, `${width}: an empty Write says so`);
    const everyCard = await open(every);
    assert.equal((await everyCard.locator("pre.call").first().textContent()).includes('"replace_all":true'), true, `${width}: an Edit's replace_all shows`);
    const notebookCard = await open(notebook);
    assert.equal((await notebookCard.locator("pre.call").first().textContent()).includes('"edit_mode":"delete"'), true, `${width}: a NotebookEdit's mode shows`);
    const unboxedCard = await open(unboxed);
    assert.equal((await unboxedCard.locator("pre.call").textContent()).includes('"dangerouslyDisableSandbox":true'), true, `${width}: a shell call's options show`);
    const fitsOptions = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(fitsOptions, true, `${width}: the options fit the page`);
    await screenshotRedrawn(unboxedCard, { path: path.join(work, `options-${width}-${colorScheme}.png`) });
    assert.deepEqual(errors, []);
    console.log(`PASS ${width} ${colorScheme}: a production or unpinned secrets read offers no Send as you and says why,`
      + " a production one no rule; a list of production's secret names offers a rule;"
      + " a long call, shell or not, shows whole");
    await context.close();
  }
  console.log(`Screenshots in ${work}`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close();
  server.kill();
});
