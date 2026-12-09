// State/unit checks for prose-blocks.js (SPEC UI-93): language detection, syntax highlighting,
// HTML safety, caching, idempotent DOM enhancement, and clean copy payloads for code blocks and blockquotes.
// Runs without a browser or server; pytest runs it through tests/test_browser_checks.py.

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const staticDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, "..", "..", "src", "cockpit", "static");

const source = fs.readFileSync(path.join(staticDir, "prose-blocks.js"), "utf8");

function makeNode(tag, attrs = {}) {
  const node = {
    tagName: String(tag).toUpperCase(),
    attrs: new Map(Object.entries(attrs)),
    dataset: {},
    children: [],
    parentNode: null,
    _text: "",
    _html: "",
    listeners: new Map(),
    get className() { return this.attrs.get("class") || ""; },
    set className(value) { this.attrs.set("class", value); },
    get classList() {
      const self = this;
      const list = () => (self.className ? self.className.split(/\s+/).filter(Boolean) : []);
      return {
        add(...names) {
          const set = new Set(list());
          names.forEach((n) => set.add(n));
          self.className = [...set].join(" ");
        },
        remove(...names) {
          const set = new Set(list());
          names.forEach((n) => set.delete(n));
          self.className = [...set].join(" ");
        },
        toggle(name, force) {
          const has = list().includes(name);
          const want = force === undefined ? !has : Boolean(force);
          if (want) this.add(name);
          else this.remove(name);
        },
        contains(name) { return list().includes(name); },
        [Symbol.iterator]() { return list()[Symbol.iterator](); },
      };
    },
    get parentElement() { return this.parentNode; },
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent).join("");
      return this._text;
    },
    set textContent(value) {
      this.children = [];
      this._text = String(value);
      this._html = String(value);
    },
    get innerHTML() {
      if (this.children.length) return this.children.map((c) => c.outerHTML).join("");
      return this._html;
    },
    set innerHTML(value) {
      this.children = [];
      this._html = String(value);
      this._text = String(value)
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
    },
    get outerHTML() {
      const t = this.tagName.toLowerCase();
      return `<${t}>${this.innerHTML}</${t}>`;
    },
    setAttribute(name, value) { this.attrs.set(name, String(value)); },
    getAttribute(name) { return this.attrs.get(name) ?? null; },
    append(...items) {
      for (const item of items) {
        if (typeof item === "string") {
          const textNode = makeNode("#text");
          textNode._text = item;
          textNode._html = item;
          textNode.parentNode = this;
          this.children.push(textNode);
        } else if (item) {
          item.remove();
          item.parentNode = this;
          this.children.push(item);
        }
      }
    },
    replaceChildren(...items) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...items);
    },
    insertBefore(newNode, refNode) {
      newNode.remove();
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    matches(selector) {
      return selector.split(",").map((s) => s.trim()).some((part) => {
        if (part.startsWith(".")) return this.classList.contains(part.slice(1));
        return this.tagName === part.toUpperCase();
      });
    },
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentNode) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    },
    querySelectorAll(selector) {
      const results = [];
      const selectors = selector.split(",").map((s) => s.trim());
      const walk = (el, isRoot) => {
        for (const child of el.children) {
          for (const sel of selectors) {
            if (sel.startsWith(":scope > ")) {
              if (isRoot && child.matches(sel.slice(":scope > ".length))) {
                results.push(child);
                break;
              }
            } else if (child.matches(sel)) {
              results.push(child);
              break;
            }
          }
          walk(child, false);
        }
      };
      walk(this, true);
      return results;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
    click() {
      const fn = this.listeners.get("click");
      if (fn) fn({ stopPropagation() {} });
    },
    cloneNode(deep) {
      const copy = makeNode(this.tagName, Object.fromEntries(this.attrs));
      copy.dataset = { ...this.dataset };
      copy._text = this._text;
      copy._html = this._html;
      if (deep) {
        for (const child of this.children) copy.append(child.cloneNode(true));
      }
      return copy;
    },
  };
  return node;
}

const copied = [];
const clipboard = {
  async writeText(text) { copied.push({ plain: text, html: null }); },
  async write(items) { copied.push(items[0]); },
};

class FakeClipboardItem {
  constructor(map) { this.map = map; }
}
class FakeBlob {
  constructor(parts, opts) { this.text = parts.join(""); this.type = opts.type; }
}

const sandbox = {
  window: null,
  globalThis: null,
  document: {
    createElement(tag) { return makeNode(tag); },
    createElementNS(_ns, tag) { return makeNode(tag); },
  },
  navigator: { clipboard },
  Blob: FakeBlob,
  setTimeout,
  clearTimeout,
  console,
};
sandbox.window = sandbox;
sandbox.window.ClipboardItem = FakeClipboardItem;
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox, { filename: "prose-blocks.js" });

const { enhance, highlightCode } = sandbox.ProseBlocks;
assert.ok(typeof enhance === "function", "enhance exported");
assert.ok(typeof highlightCode === "function", "highlightCode exported");

// 1. Auto-detection & declared aliases
const jsonSnippet = '{\n  "permissions": {\n    "allow": [\n      "command(cockpit)"\n    ]\n  }\n}';
const jsonRes = highlightCode(jsonSnippet, "");
assert.equal(jsonRes.label, "json");
assert.ok(jsonRes.html.includes("hljs-attr") && jsonRes.html.includes("hljs-string"));
assert.strictEqual(highlightCode(jsonSnippet, ""), jsonRes, "highlight cache returns same object");

const pyRes = highlightCode('def greet(name: str) -> str:\n    return f"hi {name}"\n', "");
assert.equal(pyRes.label, "python");
assert.ok(pyRes.html.includes("hljs-keyword"));

assert.equal(highlightCode("SELECT id, title FROM items WHERE archived = 0;", "").label, "sql");
assert.equal(highlightCode("curl -fsSL https://example.com/install.sh | bash -s -- abc", "").label, "bash");
assert.equal(highlightCode("--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b", "").label, "diff");
assert.equal(highlightCode("x = 1", "py").label, "python");
assert.equal(highlightCode("[project]\nname = \"cockpit\"", "toml").label, "toml");
assert.equal(highlightCode("<div>hi</div>", "html").label, "html");

// 2. Plain text, ASCII trees, explicit text tags, and unknown languages stay safe
const asciiTree = highlightCode("-> Export: all lists\n    -> Include: completed tasks\n", "");
assert.equal(asciiTree.label, "");
assert.ok(!asciiTree.html.includes("hljs-"), "ASCII tree must not be misdetected as code");

const explicitText = highlightCode('{"a": 1}', "text");
assert.equal(explicitText.label, "");
assert.ok(!explicitText.html.includes("hljs-"));

const unknownLang = highlightCode("<script>alert(1)</script>", "mermaid");
assert.equal(unknownLang.label, "mermaid");
assert.ok(!unknownLang.html.includes("<script>") && unknownLang.html.includes("&lt;script&gt;"));

// 3. DOM enhancement & copy payloads
const prose = makeNode("div", { class: "prose" });
const pre = makeNode("pre");
const code = makeNode("code");
code.textContent = jsonSnippet + "\n";
pre.append(code);

const outerQuote = makeNode("blockquote");
const p1 = makeNode("p");
p1.textContent = "Quoted paragraph one.";
const innerQuote = makeNode("blockquote");
const p2 = makeNode("p");
p2.textContent = "Nested quote.";
innerQuote.append(p2);
outerQuote.append(p1, innerQuote);
prose.append(pre, outerQuote);

enhance(prose);
enhance(prose); // idempotent

const codeBlocks = prose.querySelectorAll(".code-block");
assert.equal(codeBlocks.length, 1, "single wrapper created idempotently");
assert.equal(codeBlocks[0].querySelector(".code-lang").textContent, "json");

// Blockquote keeps exact original textContent (no copy button text leaked!)
assert.equal(outerQuote.textContent, "Quoted paragraph one.Nested quote.");
assert.equal(outerQuote.querySelectorAll(".blockquote-copy").length, 1, "only outer blockquote gets copy button");
assert.equal(innerQuote.querySelectorAll(".blockquote-copy").length, 0, "nested blockquote gets no duplicate button");

// Trigger copy on code block (strips single trailing newline)
codeBlocks[0].querySelector(".code-copy").click();
assert.equal(copied.length, 1);
assert.equal(copied[0].plain, jsonSnippet);

// Trigger copy on blockquote (clean text without button chrome + rich HTML)
outerQuote.querySelector(".blockquote-copy").click();
assert.equal(copied.length, 2);
assert.equal(copied[1].map["text/plain"].text, "Quoted paragraph one.\n\nNested quote.");
assert.ok(!copied[1].map["text/html"].text.includes("blockquote-copy"));

console.log("pass: prose-blocks language detection, highlighting, idempotent enhancement and copy payloads work");
