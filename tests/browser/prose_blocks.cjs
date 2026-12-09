// Code blocks and blockquotes in prose (SPEC UI-93):
// - Every code block shows a header bar with declared or auto-detected language and an always-visible Copy button
//   that stays pinned while wide code scrolls horizontally, with syntax highlighting in light and dark themes.
// - Plain text / ASCII diagrams stay unhighlighted without a bogus language label, while still keeping Copy.
// - Every outer blockquote carries an always-visible Copy button without changing blockquote.textContent or
//   duplicating buttons on nested blockquotes.
// - Clicking Copy writes clean text to the clipboard (no UI labels, no trailing newline on code) and shows Copied.
// - Works on Next up (including inside <details>), Briefing, and Spec with zero page errors or CSP violations.
//
// Usage: node tests/browser/prose_blocks.cjs

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { workFolder, fullState } = require("./work.cjs");

const PLAYWRIGHT = process.env.PLAYWRIGHT_MODULE || "playwright";
const CHROMIUM = process.env.BROWSER_EXECUTABLE || undefined;
const ROOT = path.resolve(__dirname, "..", "..");
const PYTHON = fs.existsSync(path.join(ROOT, ".venv", "bin", "python"))
  ? path.join(ROOT, ".venv", "bin", "python")
  : path.join(ROOT, "..", "..", "..", ".venv", "bin", "python");

const { chromium } = require(PLAYWRIGHT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const JSON_SNIPPET = [
  "{",
  '  "permissions": {',
  '    "allow": [',
  '      "mcp(tasks/*)",',
  '      "command(gh)",',
  '      "command(cockpit)"',
  "    ]",
  "  }",
  "}",
].join("\n");

const WIDE_PYTHON = [
  "def export_completed_tasks(lists: list[str], include_archived: bool = False) -> dict[str, int]:",
  '    """Long line to verify horizontal scrolling keeps the code header and Copy button pinned in view."""',
  '    return {name: len(name) for name in lists if include_archived or not name.startswith("_")}',
].join("\n");

const ASCII_TREE = "-> Export: all lists\n    -> Include: completed tasks";
const QUOTE_TEXT = "Keep code blocks and blockquotes easy to copy with one click.";
const NESTED_QUOTE_TEXT = "Nested reply stays part of the outer quote.";

const STEP_BODY = [
  "Review the configuration and quoted note below.",
  "",
  `> ${QUOTE_TEXT}`,
  ">",
  `>> ${NESTED_QUOTE_TEXT}`,
  "",
  "```python",
  WIDE_PYTHON,
  "```",
  "",
  "```",
  ASCII_TREE,
  "```",
].join("\n");

const DETAIL_BODY = [
  "Unlabeled JSON snippet to test auto-detection:",
  "",
  "```",
  JSON_SNIPPET,
  "```",
].join("\n");

const VIEWS = [
  { name: "desktop-light", viewport: { width: 1280, height: 900 }, colorScheme: "light" },
  { name: "desktop-dark", viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
  { name: "phone", viewport: { width: 390, height: 844 }, colorScheme: "light", isMobile: true, hasTouch: true },
];

let failures = 0;
function check(ok, words, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${words}${ok || !detail ? "" : ` (${detail})`}`);
  if (!ok) failures += 1;
}

async function main() {
  const work = workFolder("cockpit-prose-blocks-");
  const server = spawn(PYTHON, [path.join(__dirname, "serve_preview.py"), work], { stdio: ["ignore", "inherit", "inherit"] });
  let browser = null;
  try {
    const info = await harnessUp(work, server);
    const cookie = `${info.name}=${info.value}`;
    const apiHeaders = {
      authorization: `Bearer ${"t".repeat(40)}`,
      "content-type": "application/json",
      "x-cockpit-as": "test",
    };

    // Snooze existing queued steps so our synthetic test step is unambiguously Next up.
    const initialState = await fetch(`${info.origin}/api/state`, { headers: { cookie } }).then((r) => r.json());
    const later = new Date(Date.now() + 24 * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");
    for (const queued of initialState.queue || []) {
      await fetch(`${info.origin}/api/steps/${queued.id}/snooze`, {
        method: "POST",
        headers: { cookie, origin: info.origin, "content-type": "application/json" },
        body: JSON.stringify({ until: later }),
      });
    }

    // Put a synthetic item and step with code blocks (labeled, unlabeled JSON, ASCII plain text) and blockquotes.
    const itemRes = await fetch(`${info.origin}/api/items`, {
      method: "PUT",
      headers: apiHeaders,
      body: JSON.stringify({
        key: "note:prose-blocks-check",
        title: "Check prose code & quotes",
        project: "tasks",
        priority: "urgent",
        stage: "review",
      }),
    });
    if (!itemRes.ok) throw new Error(`put item failed: ${itemRes.status} ${await itemRes.text()}`);
    const item = await itemRes.json();

    const stepRes = await fetch(`${info.origin}/api/steps`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        item_id: item.id,
        need: "decide",
        ask: "Check code highlighting and copy buttons",
        why: "Verifying code block and blockquote copy UX.",
        body: STEP_BODY,
        details: [{ title: "Exact JSON snippet & narrower options", body: DETAIL_BODY }],
        answers: ["Looks good", "Adjust styling"],
        score: 99,
      }),
    });
    if (!stepRes.ok) throw new Error(`put step failed: ${stepRes.status} ${await stepRes.text()}`);
    const step = (await stepRes.json()).step;

    browser = await chromium.launch({ executablePath: CHROMIUM });

    for (const view of VIEWS) {
      const { name, ...options } = view;
      console.log(`-- ${name}`);
      const context = await browser.newContext({
        ...options,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await context.setExtraHTTPHeaders({ cookie });
      const page = await context.newPage();
      const errors = [];
      const csp = [];
      page.on("pageerror", (err) => errors.push(String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error" && /Content Security Policy/i.test(msg.text())) csp.push(msg.text());
      });
      await page.addLocatorHandler(page.locator("dialog#idle[open]"), (dialog) => dialog.locator("button", { hasText: "Return" }).click());

      await page.goto(`${info.origin}/`, { waitUntil: "load", timeout: 120e3 });
      const card = page.locator(`article.next-card[data-step="${step.id}"]`);
      await card.waitFor({ timeout: 30e3 });

      // Open the collapsed detail with the unlabeled JSON snippet.
      await card.locator("details.detail > summary").first().click();
      await sleep(250);

      // Verify all three code blocks on the card.
      const blocks = await card.evaluate(() => [...document.querySelectorAll(".code-block")].map((wrap) => ({
        lang: wrap.querySelector(".code-lang")?.textContent || "",
        copyText: wrap.querySelector(".code-copy")?.textContent.trim() || "",
        copyVisible: wrap.querySelector(".code-copy") ? getComputedStyle(wrap.querySelector(".code-copy")).visibility !== "hidden" && getComputedStyle(wrap.querySelector(".code-copy")).opacity !== "0" : false,
        highlighted: wrap.querySelectorAll("code span[class^='hljs-']").length > 0,
        attrs: wrap.querySelectorAll("code .hljs-attr").length,
        keywords: wrap.querySelectorAll("code .hljs-keyword").length,
      })));
      check(blocks.length === 3, `${name}: renders three enhanced code blocks`, JSON.stringify(blocks));
      check(blocks[0]?.lang === "python" && blocks[0]?.highlighted && blocks[0]?.keywords > 0, `${name}: python block labeled and highlighted`, JSON.stringify(blocks[0]));
      check(blocks[1]?.lang === "" && !blocks[1]?.highlighted && blocks[1]?.copyVisible, `${name}: ASCII diagram stays plain with Copy button`, JSON.stringify(blocks[1]));
      check(blocks[2]?.lang === "json" && blocks[2]?.highlighted && blocks[2]?.attrs >= 2, `${name}: unlabeled JSON inside details auto-detected and highlighted`, JSON.stringify(blocks[2]));
      check(blocks.every((b) => b.copyVisible && b.copyText === "Copy"), `${name}: every code block has an always-visible Copy button`, JSON.stringify(blocks));

      // Verify horizontal scroll keeps header and copy button pinned.
      const pinCheck = await card.evaluate(() => {
        const pyBlock = document.querySelectorAll(".code-block")[0];
        const pre = pyBlock.querySelector("pre");
        const btn = pyBlock.querySelector(".code-copy");
        const before = btn.getBoundingClientRect().right;
        pre.scrollLeft = 200;
        const after = btn.getBoundingClientRect().right;
        return { scrollable: pre.scrollWidth > pre.clientWidth, moved: Math.abs(after - before) };
      });
      check(pinCheck.moved < 1, `${name}: Copy button stays pinned during horizontal scroll`, JSON.stringify(pinCheck));

      // Click Copy on the unlabeled JSON block and check clipboard + Copied state.
      const jsonCopy = card.locator(".code-block").nth(2).locator(".code-copy");
      await jsonCopy.click();
      await sleep(100);
      const copiedJson = await page.evaluate(() => navigator.clipboard.readText());
      const jsonBtnLabel = await jsonCopy.textContent();
      const jsonBtnCopied = await jsonCopy.evaluate((el) => el.classList.contains("copied"));
      check(copiedJson === JSON_SNIPPET, `${name}: code Copy writes exact JSON without trailing newline`, JSON.stringify(copiedJson));
      check(jsonBtnLabel?.trim() === "Copied" && jsonBtnCopied, `${name}: code Copy button shows Copied feedback`, `${jsonBtnLabel} / ${jsonBtnCopied}`);

      // Verify blockquote copy button (always visible, no duplicate on nested quote, clean textContent).
      const quoteInfo = await card.evaluate(() => {
        const outer = document.querySelector(".prose blockquote");
        const nested = outer?.querySelector("blockquote");
        const btn = outer?.querySelector(":scope > .blockquote-copy");
        return {
          outerButtons: outer ? outer.querySelectorAll(":scope > .blockquote-copy").length : 0,
          nestedButtons: nested ? nested.querySelectorAll(".blockquote-copy").length : -1,
          title: btn?.getAttribute("title") || btn?.dataset.tip || "",
          visible: btn ? getComputedStyle(btn).visibility !== "hidden" && Number(getComputedStyle(btn).opacity) > 0 : false,
          textContent: outer?.textContent || "",
        };
      });
      check(quoteInfo.outerButtons === 1 && quoteInfo.nestedButtons === 0 && quoteInfo.visible, `${name}: outer blockquote has one visible Copy button and nested has none`, JSON.stringify(quoteInfo));
      check(quoteInfo.title === "Copy quote", `${name}: blockquote icon button has short Copy quote hover text`, quoteInfo.title);
      check(!quoteInfo.textContent.includes("Copy"), `${name}: blockquote textContent stays clean`, quoteInfo.textContent);

      // Click Copy on the blockquote and verify clipboard payload.
      await card.locator(".prose blockquote > .blockquote-copy").first().click();
      await sleep(100);
      const copiedQuote = await page.evaluate(() => navigator.clipboard.readText());
      check(copiedQuote.includes(QUOTE_TEXT) && copiedQuote.includes(NESTED_QUOTE_TEXT) && !copiedQuote.includes("Copy"), `${name}: blockquote Copy writes clean quote text`, JSON.stringify(copiedQuote));

      // Verify no horizontal overflow on the viewport.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 1, `${name}: no horizontal page overflow`, `overflow=${overflow}px`);

      // Wait for Copied state to reset before taking clean steady-state screenshot.
      await sleep(1600);
      await card.screenshot({ path: path.join(work, `prose-${name}.png`) });

      // Also smoke-check /spec and /briefing for clean load with prose-blocks.js.
      if (name === "desktop-light") {
        await page.goto(`${info.origin}/briefing`, { waitUntil: "load", timeout: 60e3 });
        await sleep(300);
        await page.goto(`${info.origin}/spec`, { waitUntil: "load", timeout: 60e3 });
        await sleep(300);
        const specProseBlocks = await page.evaluate(() => typeof window.ProseBlocks?.enhance === "function");
        check(specProseBlocks, `${name}: ProseBlocks loaded on /spec`);
      }

      check(errors.length === 0, `${name}: no page errors`, errors.join(" | "));
      check(csp.length === 0, `${name}: no CSP violations`, csp.join(" | "));
      await context.close();
    }

    console.log(`screenshots: ${work}`);
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
  }
  process.exit(failures ? 1 : 0);
}

async function harnessUp(work, server) {
  const file = path.join(work, "cookie.json");
  const deadline = Date.now() + 180e3;
  while (Date.now() < deadline) {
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
  process.exit(1);
});
