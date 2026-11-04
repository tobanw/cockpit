// Isolated browser checks for delayed saves, permission-rule ordering and unavailable machine readings.
// Requests are held and answered with page.route, as in feedback_waits.cjs; no live data or sign-in is used.
// Usage: node tests/browser/reviewed_fixes.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require(path.join(os.homedir(), ".npm/_npx/abc93a61346c2031/node_modules/playwright"));
const CHROMIUM = path.join(os.homedir(), ".cache/ms-playwright/chromium-1194/chrome-linux/chrome");
const staticDir = path.join(__dirname, "../../src/cockpit/static");
const source = (name) => fs.readFileSync(path.join(staticDir, name), "utf8");
const between = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));

async function setup(browser) {
  const page = await browser.newPage();
  await page.route("http://127.0.0.1:8790/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Test</title><button>Act</button>" }));
  await page.goto("http://127.0.0.1:8790/");
  await page.addScriptTag({ content: source("errors.js") });
  return page;
}

async function rules(browser) {
  const page = await setup(browser);
  const requests = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const enabled = new Set();
  await page.route("**/api/permissions/rules**", async (route) => {
    const { rule, old } = route.request().postDataJSON();
    const action = route.request().url().split("/").pop();
    requests.push(action);
    if (requests.length === 1) await held;
    if (action === "rules") enabled.add(rule);
    else if (action === "remove") enabled.delete(rule);
    else { enabled.delete(old); enabled.add(rule); }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ allow: [...enabled], auto: [], added: true }) });
  });
  const app = source("app.js");
  await page.addScriptTag({ content: `
    const ui = { permissions: { allow: [], auto: [] }, sendCount: 0, busy: new Set(), drafts: new Map() };
    function renderPermissions() {} function refresh() {} function toast() {}
    async function api(method, path, body) {
      const response = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error('refused');
      return response.json();
    }
    ${between(app, "async function run(key, work, success)", "// An undo pressed")}
    ${between(app, "let ruleChanges =", "function removeRule(")}
  ` });
  await page.evaluate(() => {
    window.added = changeRules("allow", "Bash(test)", "add", null, null);
    window.removed = changeRules("allow", "Bash(test)", "remove", null, null);
    window.changed = changeRuleBack("allow", "Bash(test)", "Bash(old)");
  });
  for (let i = 0; requests.length === 0 && i < 100; i++) await page.waitForTimeout(10);
  await page.waitForTimeout(150);
  assert.deepEqual(requests, ["rules"], "later presses wait for the delayed Add");
  release();
  await page.evaluate(() => Promise.all([added, removed, changed]));
  assert.deepEqual(requests, ["rules", "remove", "edit"], "all changes reach the server in press order");
  assert.deepEqual([...enabled], ["Bash(old)"]);
  assert.deepEqual(await page.evaluate(() => ui.permissions.allow), ["Bash(old)"]);
  await page.close();
  console.log("ok rule changes wait in press order, including change back");
}

async function saves(browser) {
  for (const name of ["spec", "skill"]) {
    const page = await setup(browser);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/document", async (route) => {
      await held;
      await route.fulfill({ status: 409, contentType: "application/json", body: '{"detail":"document changed"}' });
    });
    const spec = source("spec.js");
    await page.addScriptTag({ content: `
      const ui = { busy: false, fingerprint: '', cellsNext: [], cellChoices: new Map() };
      const DOC = { name: '${name}' };
      function holdEditors() {} function render() {} function saveNextCell() {}
      function toast(text) { window.said = text; }
      window.reloadGate = new Promise((resolve) => { window.finishReload = resolve; });
      async function load() { await window.reloadGate; }
      ${between(spec, "function save(work, done)", "// The oldest waiting chip choice")}
      window.leavingWarns = () => !dispatchEvent(new Event('beforeunload', { cancelable: true }));
    ` });
    await page.evaluate(() => {
      window.saving = save(async () => {
        const response = await fetch('/api/document', { method: 'PUT', body: 'kept edit' });
        if (!response.ok) throw new Error('document changed');
        return response.json();
      }, () => { throw new Error('refused edits must stay open'); });
    });
    assert.equal(await page.evaluate(() => leavingWarns()), true, `${name}: warns while save waits`);
    release();
    await page.waitForFunction(() => window.said === 'document changed');
    assert.equal(await page.evaluate(() => leavingWarns()), true, `${name}: warns while refusal handling reloads`);
    await page.evaluate(() => { window.finishReload(); });
    await page.evaluate(() => window.saving);
    assert.equal(await page.evaluate(() => leavingWarns()), false, `${name}: resolved outcome releases leave hold`);
    await page.close();
  }
  console.log("ok spec and skill saves hold leaving through the refused outcome");
}

async function machine(browser) {
  const page = await setup(browser);
  const app = source("app.js");
  await page.addScriptTag({ content: between(app, "function machineLamp(machine)", "function machineStrain(") });
  assert.equal(await page.evaluate(() => machineLamp({ unavailable: "Load readings are not available on this system" })), null);
  await page.close();
  console.log("ok unavailable machine readings leave the rack out");
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  try { await rules(browser); await saves(browser); await machine(browser); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
