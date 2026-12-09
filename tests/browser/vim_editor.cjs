// Isolated integration checks: no live data or real agent messages.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { workFolder } = require("./work.cjs");
const { spawn } = require("node:child_process");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, "../..");
const work = workFolder("cockpit-vim-");
const server = spawn(path.join(root, ".venv/bin/python"), [path.join(__dirname, "serve_keyboard.py"), work], {
  cwd: root, stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (data) => { serverLog += data; });
server.stderr.on("data", (data) => { serverLog += data; });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser, page;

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
  const executablePath = process.env.BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const separator = cookie.indexOf("=");
  // Chromium accepts Secure cookies on loopback, but setting a __Host- cookie via CDP requires an HTTPS URL.
  const cookieOrigin = origin.replace(/^http:/, "https:");
  await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: cookieOrigin }]);
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [], csp = [], sends = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy|violates.*directive/i.test(message.text())) csp.push(message.text()); });
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/messages")) sends.push(request.postDataJSON());
  });
  await page.goto(origin + "/");
  await page.locator("#next [data-step]").waitFor();
  const mod = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform)) ? "Meta" : "Control";
  const press = (key) => page.keyboard.press(key);
  const search = page.getByRole("combobox", { name: "Search commands, work, and sessions" });
  async function command(text) {
    await press(`${mod}+k`); await search.fill(text); await press("Enter");
  }
  async function startComposer() {
    await command("Start a new agent session");
    await page.locator('#work textarea[data-key="msg:new-session"]').waitFor({ state: "attached" });
  }
  await startComposer();
  const area = page.locator('#work textarea[data-key="msg:new-session"]');
  const editor = page.locator("#work .cm-content");
  const status = page.locator("#work .cm-vim-panel");
  assert.equal(await page.locator(".cm-editor").count(), 0);
  await area.fill("alpha beta gamma");
  await command("Enable Vim editing");
  await editor.waitFor();
  assert.equal(await area.inputValue(), "alpha beta gamma");
  assert.equal(await area.isVisible(), false);
  assert.match(await status.innerText(), /INSERT/);
  const nextStatus = page.locator("#next .composer.inline-send .cm-vim-panel").first();
  const nextEditor = page.locator("#next .composer.inline-send .cm-content").first();
  const nextArea = page.locator("#next .composer.inline-send textarea").first();
  assert.match(await nextStatus.innerText(), /INSERT/);
  await nextEditor.focus();
  await page.keyboard.type("ready");
  assert.equal(await nextArea.inputValue(), "ready");
  await press("Escape");
  assert.match(await nextStatus.innerText(), /NORMAL/);
  await page.evaluate(() => {
    document.activeElement?.blur();
    const key = document.querySelector("#next .composer.inline-send textarea")?.dataset.key;
    ui.drafts.delete(key);
    render(false);
  });
  assert.equal(await nextArea.inputValue(), "");
  assert.match(await nextStatus.innerText(), /INSERT/);
  console.log("PASS Vim is opt-in; enabling preserves an existing draft and starts all inputs in Insert mode");

  await editor.focus();
  await press("Escape");
  assert.match(await status.innerText(), /NORMAL/);
  await press("g"); await press("g"); await press("0");
  await press("d"); await press("w");
  assert.equal(await area.inputValue(), "beta gamma");
  await press("u");
  assert.equal(await area.inputValue(), "alpha beta gamma");
  await press("v"); await press("e"); await press("x");
  assert.equal(await area.inputValue(), " beta gamma");
  await press("u");
  await press("A"); await page.keyboard.type(" delta");
  assert.match(await status.innerText(), /INSERT/);
  await press("Escape");
  assert.match(await status.innerText(), /NORMAL/);
  await press("/"); await page.keyboard.type("beta");
  await page.evaluate(() => render(false));
  assert.equal(await page.locator("#work .cm-vim-panel input").evaluate((node) => node === document.activeElement), true);
  await press("Enter");
  assert.equal(await page.locator(".command-dialog[open]").count(), 0);
  await press("?"); await page.keyboard.type("alpha"); await press("Enter");
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await press("Escape");
  assert.equal(sends.length, 0);
  console.log("PASS Vim motions, operators, Visual mode, undo, Insert/Escape and search stay in the editor");

  const active = await editor.elementHandle();
  await page.evaluate(() => render(false));
  assert.equal(await editor.evaluate((node) => node === document.activeElement), true);
  assert.equal(await editor.evaluate((node, before) => node === before, active), true);
  assert.equal(await area.inputValue(), "alpha beta gamma delta");
  await press("u");
  assert.equal(await area.inputValue(), "alpha beta gamma");
  await press("Control+r");
  assert.equal(await area.inputValue(), "alpha beta gamma delta");
  const changed = await fetch(origin + "/api/items/2", {
    method: "PATCH", headers: { Authorization: `Bearer ${"t".repeat(40)}`, "X-Cockpit-As": "vim-test",
      "Content-Type": "application/json" }, body: JSON.stringify({ summary: "Changed during prompt editing" }),
  });
  assert.equal(changed.ok, true);
  await page.waitForFunction(() => ui.state.items.some((item) => item.summary === "Changed during prompt editing"));
  assert.equal(await editor.evaluate((node, before) => node === before, active), true);
  await press(`${mod}+k`); await press("Escape");
  assert.equal(await editor.evaluate((node) => node === document.activeElement), true);
  await press("Tab");
  assert.equal(await editor.evaluate((node) => node === document.activeElement), false);
  console.log("PASS Cursor, mode, undo and focus survive action/poll redraws; Cmd+K returns focus and Tab exits");

  await page.reload(); await page.locator("#next [data-step]").waitFor({ state: "attached" });
  await startComposer();
  await editor.waitFor();
  assert.equal(await area.inputValue(), "alpha beta gamma delta");
  assert.match(await status.innerText(), /INSERT/);
  // The Settings page (CONTROL-35), in another tab, turns it off here.
  const settings = await context.newPage();
  await settings.goto(origin + "/settings");
  const toggle = settings.getByRole("combobox", { name: "Vim editing", exact: true });
  assert.equal(await toggle.inputValue(), "on");
  await toggle.selectOption("off");
  await page.waitForFunction(() => !document.querySelector(".cm-editor"));
  assert.equal(await area.inputValue(), "alpha beta gamma delta");
  await settings.close();
  await command("Enable Vim editing");
  console.log("PASS Preference and drafts survive reload; settings switch restores the native field without losing text");

  const second = await context.newPage();
  await second.goto(origin + "/"); await second.locator("#next [data-step]").waitFor();
  await command("Disable Vim editing");
  await second.waitForFunction(() => !CockpitEditor.get());
  await command("Enable Vim editing");
  await second.waitForFunction(() => CockpitEditor.get());
  await second.close();
  console.log("PASS Vim preference synchronizes across tabs");

  await editor.focus();
  assert.match(await status.innerText(), /INSERT/);
  // The switches above leave the cursor wherever the last mount put it; the words go at the end.
  await area.evaluate((node) => CockpitEditor.end(node));
  await page.keyboard.type(" more");
  const text = await area.inputValue();
  const beforeIme = sends.length;
  // A composition that has started but not yet changed the text: only the platform's modifier is held.
  await editor.dispatchEvent("compositionstart", { data: "" });
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", [mod === "Meta" ? "metaKey" : "ctrlKey"]: true });
  await editor.dispatchEvent("compositionend", { data: "" });
  await page.waitForTimeout(100);
  assert.equal(sends.length, beforeIme);
  const response = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/api/messages"));
  await press(`${mod}+Enter`);
  assert.equal((await response).ok(), true);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, text);
  console.log("PASS Cmd/Ctrl+Enter sends the full edited prompt once; IME composition cannot send");

  await startComposer();
  await editor.focus();
  assert.match(await status.innerText(), /INSERT/);
  await page.keyboard.type("Test prompt after delivery");
  await press("Escape");
  assert.match(await status.innerText(), /NORMAL/);
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.screenshot({ path: path.join(work, "vim-editor-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.scrollIntoViewIfNeeded();
  assert.equal(await editor.evaluate((node) => node.getBoundingClientRect().right <= innerWidth), true);
  await page.screenshot({ path: path.join(work, "vim-editor-mobile.png") });
  await page.route("**/api/messages", (route) => route.fulfill({ status: 409,
    contentType: "application/json", body: JSON.stringify({ detail: "Test delivery refusal" }) }));
  await editor.focus();
  const failedText = await area.inputValue();
  const refused = page.waitForResponse((response) => response.status() === 409 && response.url().endsWith("/api/messages"));
  await press(`${mod}+Enter`);
  await refused;
  await page.waitForFunction((text) => document.querySelector('#work textarea[data-key="msg:new-session"]')?.value === text, failedText);
  assert.equal(await editor.isVisible(), true);
  await page.unroute("**/api/messages");
  console.log("PASS Sending from Normal mode uses the same delivery path; a refused send restores the edited draft");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator(".sidebar-add:visible").click();
  const addEditor = page.getByRole("textbox", { name: "New item", exact: true });
  const addArea = page.locator('#add-box textarea[data-key="add:new"]');
  const addStatus = page.locator("#add-box .cm-vim-panel");
  assert.equal(await addEditor.evaluate((node) => node === document.activeElement), true);
  assert.match(await addStatus.innerText(), /INSERT/);
  await page.keyboard.type("Write a grocery list");
  await press("Enter");
  await page.keyboard.type("Include rice and beans");
  assert.equal(await addArea.inputValue(), "Write a grocery list\nInclude rice and beans");
  for (const type of ["paste", "drop"]) {
    await addEditor.evaluate((node, type) => {
      const data = new DataTransfer();
      const pixel = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=");
      data.items.add(new File([Uint8Array.from(pixel, (byte) => byte.charCodeAt(0))], `${type}.png`, { type: "image/png" }));
      const event = type === "paste" ? new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true })
        : new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true });
      node.dispatchEvent(event);
    }, type);
  }
  assert.equal(await page.locator("#add-box .thumb-remove").count(), 2);
  assert.equal(await addArea.inputValue(), "Write a grocery list\nInclude rice and beans");
  assert.equal(await addEditor.evaluate((node) => node === document.activeElement), true);
  assert.match(await addStatus.innerText(), /INSERT/);
  await press("Escape");
  assert.match(await addStatus.innerText(), /NORMAL/);
  await press("w");
  assert.equal(await page.locator("#add-box").isVisible(), true);
  await page.locator("#add-box .add-panel").screenshot({ path: path.join(work, "add-vim-editor.png") });
  const added = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/api/items/add"), { timeout: 15000 });
  await press(`${mod}+Enter`);
  assert.equal(await page.locator("#add-box").isHidden(), true);
  const addResponse = await added;
  assert.equal(addResponse.ok(), true);
  assert.equal(addResponse.request().postDataJSON().text, "Write a grocery list\nInclude rice and beans");
  console.log("PASS Add supports Vim, keeps focus and mode when images are pasted or dropped, and submits with Cmd/Ctrl+Enter");

  const blocked = await context.newPage();
  await blocked.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new Error("Storage is blocked"); };
    Storage.prototype.setItem = () => { throw new Error("Storage is blocked"); };
  });
  await blocked.goto(origin + "/");
  await blocked.locator("#next [data-step]").waitFor();
  assert.equal(await blocked.evaluate(() => CockpitEditor.get()), false);
  await blocked.keyboard.press(`${mod}+k`);
  await blocked.getByRole("combobox", { name: "Search commands, work, and sessions" }).fill("Enable Vim editing");
  await blocked.keyboard.press("Enter");
  assert.equal(await blocked.evaluate(() => CockpitEditor.get()), true);
  await blocked.close();
  console.log("PASS Blocked browser storage still allows Vim editing for the current page");

  assert.deepEqual(errors, []);
  assert.deepEqual(csp, []);
  console.log(`PASS Dark/light/mobile layout, no CSP violations or browser errors; screenshots in ${work}`);
})().catch(async (error) => {
  console.error(error);
  if (page) {
    console.error(await page.evaluate(() => ({ active: document.activeElement?.outerHTML.slice(0, 500),
      fields: [...document.querySelectorAll("#work textarea")].map((n) => ({ key: n.dataset.key, value: n.value })),
      status: document.querySelector("#work .cm-vim-panel")?.textContent })));
    await page.screenshot({ path: path.join(work, "failure.png") });
    console.error(`Screenshot: ${path.join(work, "failure.png")}`);
  }
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close(); server.kill();
});
