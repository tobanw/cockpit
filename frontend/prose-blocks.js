import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import nginx from "highlight.js/lib/languages/nginx";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const LANGUAGES = {
  bash,
  c,
  cpp,
  css,
  diff,
  dockerfile,
  go,
  graphql,
  ini,
  java,
  javascript,
  json,
  kotlin,
  makefile,
  markdown,
  nginx,
  php,
  plaintext,
  python,
  ruby,
  rust,
  scss,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
};

for (const [name, grammar] of Object.entries(LANGUAGES)) {
  hljs.registerLanguage(name, grammar);
}

// Explicit plain-text fence tags: never auto-detect or highlight these.
const PLAIN_TAGS = new Set(["text", "txt", "plain", "plaintext", "none", "nohighlight", "raw"]);

// Map common Markdown fence tags to registered highlight.js grammar names.
const ALIASES = {
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  console: "shell",
  "shell-session": "shell",
  py: "python",
  py3: "python",
  python3: "python",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  yml: "yaml",
  toml: "ini",
  conf: "ini",
  cfg: "ini",
  env: "ini",
  dotenv: "ini",
  html: "xml",
  htm: "xml",
  svg: "xml",
  xhtml: "xml",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  h: "c",
  patch: "diff",
  docker: "dockerfile",
  md: "markdown",
  mk: "makefile",
  make: "makefile",
  gql: "graphql",
  golang: "go",
  psql: "sql",
  postgres: "sql",
  mysql: "sql",
  sqlite: "sql",
};

// Keep canonical short tags when users write familiar ones (e.g. "html", "toml", "tsx"),
// while normalizing terse aliases like "py" -> "python" and "yml" -> "yaml".
const DISPLAY_NAMES = {
  py: "python",
  py3: "python",
  python3: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  yml: "yaml",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  "c++": "cpp",
  docker: "dockerfile",
  md: "markdown",
  mk: "makefile",
  make: "makefile",
  gql: "graphql",
  golang: "go",
};

// High-signal subset used for auto-detection when a code fence omits its language.
const AUTO_SUBSET = [
  "python",
  "javascript",
  "typescript",
  "json",
  "bash",
  "sql",
  "yaml",
  "ini",
  "xml",
  "css",
  "go",
  "rust",
  "java",
  "c",
  "cpp",
  "ruby",
  "dockerfile",
  "diff",
  "makefile",
];

const MAX_HIGHLIGHT_CHARS = 50_000;
const CACHE_LIMIT = 256;
const MIN_AUTO_RELEVANCE = 4;
const HIGHLIGHT_CACHE = new Map();

const SVG_NS = "http://www.w3.org/2000/svg";
const FALLBACK_ICONS = {
  copy: '<rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5"/><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/>',
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
};

function makeIcon(name) {
  if (typeof globalThis.Icons !== "undefined" && typeof globalThis.Icons.icon === "function") {
    return globalThis.Icons.icon(name);
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `icon icon-${name}`);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = FALLBACK_ICONS[name] || "";
  return svg;
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cacheGet(key) {
  if (!HIGHLIGHT_CACHE.has(key)) return null;
  const value = HIGHLIGHT_CACHE.get(key);
  HIGHLIGHT_CACHE.delete(key);
  HIGHLIGHT_CACHE.set(key, value);
  return value;
}

function cacheSet(key, value) {
  if (HIGHLIGHT_CACHE.size >= CACHE_LIMIT) {
    const oldest = HIGHLIGHT_CACHE.keys().next().value;
    if (oldest !== undefined) HIGHLIGHT_CACHE.delete(oldest);
  }
  HIGHLIGHT_CACHE.set(key, value);
}

function detectStructured(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Shebang detection.
  if (trimmed.startsWith("#!")) {
    const first = trimmed.split("\n", 1)[0].toLowerCase();
    if (/\bpython\d*\b/.test(first)) return { grammar: "python", label: "python" };
    if (/\b(bash|sh|zsh)\b/.test(first)) return { grammar: "bash", label: "bash" };
    if (/\bnode\b/.test(first)) return { grammar: "javascript", label: "javascript" };
    if (/\bruby\b/.test(first)) return { grammar: "ruby", label: "ruby" };
  }

  // Exact JSON object or array (high confidence, catches short config snippets cleanly).
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return { grammar: "json", label: "json" };
    } catch {
      // Not valid JSON; fall through to general detection.
    }
  }

  // Unified diff.
  if (/^diff --git /m.test(trimmed) || (/^--- /m.test(trimmed) && /^\+\+\+ /m.test(trimmed) && /^@@ /m.test(trimmed))) {
    return { grammar: "diff", label: "diff" };
  }

  // HTML / XML document or tag block.
  if (/^<!doctype\s+html\b/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    return { grammar: "xml", label: "html" };
  }

  // SQL statements.
  if (/^(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW)|ALTER\s+TABLE|WITH\s+\w+\s+AS)\b/i.test(trimmed)) {
    return { grammar: "sql", label: "sql" };
  }

  // Common single/multi-line shell commands.
  if (/^(?:\$\s+)?(?:git|npm|npx|uv|uvx|pip|pytest|python3?|node|curl|docker|kubectl|gh|cockpit|cd|ls|rg|grep|awk|sed|export|chmod|mkdir|cp|mv|rm|cat|echo|brew|ssh|scp|tar|make|cargo|go)\s+\S/.test(trimmed)) {
    const lines = trimmed.split("\n");
    const hasShellSignals = /[|&;]|--[a-z]|^\$\s|\\\s*$|^export\s/m.test(trimmed) || lines.length <= 4;
    if (hasShellSignals) return { grammar: "bash", label: "bash" };
  }

  return null;
}

function plausibleAutoMatch(lang, raw, relevance) {
  if (!lang || relevance < MIN_AUTO_RELEVANCE) return false;
  const trimmed = raw.trim();
  const lines = trimmed.split("\n");

  // Guard against false positives on ASCII diagrams, arrow trees, and plain prose lines.
  if (lang === "yaml") {
    const keyLines = lines.filter((line) => /^\s*[\w.-]+\s*:(?:\s|$)/.test(line)).length;
    const arrowLines = lines.filter((line) => /^\s*(?:->|=>|[-*]\s+->)/.test(line)).length;
    if (arrowLines > 0 || keyLines < 2) return false;
  }
  if (lang === "xml") {
    if (!/<[a-zA-Z][\w:-]*(?:\s[^>]*)?>/.test(trimmed)) return false;
  }
  if (lang === "ini") {
    const sectionOrPair = lines.filter((line) => /^\s*(?:\[[\w.-]+\]|[\w.-]+\s*=\s*.+)$/.test(line)).length;
    if (sectionOrPair < 2) return false;
  }
  if (lang === "css") {
    if (!/[{]/.test(trimmed) || !/:[^:]+;/.test(trimmed)) return false;
  }
  if (lang === "makefile") {
    if (!/^[a-zA-Z0-9_.-]+\s*:/m.test(trimmed) || !/^\t/m.test(trimmed)) return false;
  }
  if (lang === "diff") {
    if (!/^@@ /m.test(trimmed) && !/^diff --git /m.test(trimmed)) return false;
  }
  return true;
}

function labelFor(rawTag, resolvedGrammar) {
  if (rawTag) {
    const lower = rawTag.toLowerCase();
    if (PLAIN_TAGS.has(lower)) return "";
    return DISPLAY_NAMES[lower] || lower;
  }
  if (!resolvedGrammar || resolvedGrammar === "plaintext") return "";
  if (resolvedGrammar === "xml") return "xml";
  return resolvedGrammar;
}

export function highlightCode(raw, declaredLang) {
  const tag = (declaredLang || "").trim().toLowerCase();
  const cacheKey = `${tag}\0${raw}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  let result;
  if (!raw || raw.length > MAX_HIGHLIGHT_CHARS) {
    result = { html: escapeHtml(raw || ""), label: labelFor(tag, "") };
  } else if (tag) {
    if (PLAIN_TAGS.has(tag)) {
      result = { html: escapeHtml(raw), label: "" };
    } else {
      const grammar = LANGUAGES[tag] ? tag : ALIASES[tag];
      if (grammar && hljs.getLanguage(grammar)) {
        try {
          const rendered = hljs.highlight(raw, { language: grammar, ignoreIllegals: true });
          result = { html: rendered.value, label: labelFor(tag, grammar) };
        } catch {
          result = { html: escapeHtml(raw), label: labelFor(tag, "") };
        }
      } else {
        // Unknown declared language: still display the tag, keep code plain and safe.
        result = { html: escapeHtml(raw), label: tag };
      }
    }
  } else {
    const structured = detectStructured(raw);
    if (structured && hljs.getLanguage(structured.grammar)) {
      try {
        const rendered = hljs.highlight(raw, { language: structured.grammar, ignoreIllegals: true });
        result = { html: rendered.value, label: structured.label };
      } catch {
        result = { html: escapeHtml(raw), label: structured.label };
      }
    } else if (raw.trim().length >= 12) {
      try {
        const auto = hljs.highlightAuto(raw, AUTO_SUBSET);
        if (plausibleAutoMatch(auto.language, raw, auto.relevance)) {
          const display = auto.language === "xml" && /<(?:div|span|p|a|ul|ol|li|section|article|header|footer|button|input|form|table|h[1-6])\b/i.test(raw)
            ? "html"
            : labelFor("", auto.language);
          result = { html: auto.value, label: display };
        } else {
          result = { html: escapeHtml(raw), label: "" };
        }
      } catch {
        result = { html: escapeHtml(raw), label: "" };
      }
    } else {
      result = { html: escapeHtml(raw), label: "" };
    }
  }

  cacheSet(cacheKey, result);
  return result;
}

function codeLanguageFromElement(codeEl) {
  if (!codeEl) return "";
  for (const cls of codeEl.classList) {
    if (cls.startsWith("language-")) return cls.slice("language-".length);
    if (cls.startsWith("lang-")) return cls.slice("lang-".length);
  }
  return "";
}

function setCopiedState(button, copied, defaultAria) {
  const iconSlot = button.querySelector(".prose-copy-icon");
  const labelSlot = button.querySelector(".label");
  if (iconSlot) iconSlot.replaceChildren(makeIcon(copied ? "check" : "copy"));
  else button.replaceChildren(makeIcon(copied ? "check" : "copy"));
  if (labelSlot) labelSlot.textContent = copied ? "Copied" : "Copy";
  button.classList.toggle("copied", copied);
  button.setAttribute("aria-label", copied ? "Copied" : defaultAria);
}

export async function copyText(text, button, html, defaultAria = "Copy") {
  try {
    if (html && typeof window !== "undefined" && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      await navigator.clipboard.write([new window.ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })]);
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("Clipboard API unavailable");
    }
  } catch (error) {
    if (typeof globalThis.logError === "function") globalThis.logError("copying", error);
    if (typeof globalThis.toast === "function") globalThis.toast("The browser blocked copying", true);
    return false;
  }
  if (button) {
    clearTimeout(button._proseCopyTimer);
    setCopiedState(button, true, defaultAria);
    button._proseCopyTimer = setTimeout(() => {
      setCopiedState(button, false, defaultAria);
    }, 1500);
  }
  return true;
}

function extractQuotePayload(blockquote) {
  const clone = blockquote.cloneNode(true);
  clone.querySelectorAll(".prose-copy, .code-head").forEach((node) => node.remove());
  // Preserve paragraph breaks cleanly when building plain text for paste targets.
  const blocks = [...clone.children];
  let plain;
  if (blocks.length > 0 && blocks.every((el) => /^(P|UL|OL|PRE|BLOCKQUOTE|DIV|H[1-6]|TABLE)$/.test(el.tagName))) {
    plain = blocks.map((el) => el.textContent.replace(/\r?\n$/, "")).join("\n\n").trim();
  } else {
    plain = clone.textContent.trim();
  }
  const html = clone.innerHTML.trim();
  return { plain, html };
}

function makeCodeCopyButton(getRaw) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button small ghost prose-copy code-copy";
  button.setAttribute("aria-label", "Copy code");
  const iconWrap = document.createElement("span");
  iconWrap.className = "prose-copy-icon";
  iconWrap.append(makeIcon("copy"));
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = "Copy";
  button.append(iconWrap, label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const raw = getRaw().replace(/\r?\n$/, "");
    copyText(raw, button, null, "Copy code");
  });
  return button;
}

function makeQuoteCopyButton(blockquote) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button small ghost icon-only prose-copy blockquote-copy";
  button.title = "Copy quote";
  button.setAttribute("aria-label", "Copy quote");
  button.append(makeIcon("copy"));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const { plain, html } = extractQuotePayload(blockquote);
    copyText(plain, button, html, "Copy quote");
  });
  return button;
}

function enhancePre(pre) {
  if (!pre || pre.closest(".code-block") || !pre.parentNode) return;
  const code = pre.querySelector(":scope > code");
  const raw = code ? code.textContent : pre.textContent;
  const declared = codeLanguageFromElement(code);
  const { html, label } = highlightCode(raw, declared);

  if (code) {
    code.innerHTML = html;
    code.classList.add("hljs");
    if (label) code.dataset.lang = label;
  }

  const wrapper = document.createElement("div");
  wrapper.className = "code-block";
  if (label) wrapper.dataset.lang = label;

  const head = document.createElement("div");
  head.className = "code-head";
  const langSpan = document.createElement("span");
  langSpan.className = "code-lang";
  langSpan.textContent = label;
  head.append(langSpan, makeCodeCopyButton(() => (code ? code.textContent : pre.textContent)));

  pre.parentNode.insertBefore(wrapper, pre);
  wrapper.append(head, pre);
}

function enhanceBlockquote(blockquote) {
  if (!blockquote || blockquote.parentElement?.closest("blockquote")) return;
  if (blockquote.querySelector(":scope > .blockquote-copy")) return;
  blockquote.classList.add("has-copy");
  blockquote.append(makeQuoteCopyButton(blockquote));
}

export function enhance(root) {
  if (!root || typeof root.querySelectorAll !== "function") return root;
  const pres = [...root.querySelectorAll("pre")];
  for (const pre of pres) enhancePre(pre);
  if (typeof root.matches === "function" && root.matches("blockquote")) {
    enhanceBlockquote(root);
  } else {
    const quotes = [...root.querySelectorAll("blockquote")];
    for (const quote of quotes) enhanceBlockquote(quote);
  }
  return root;
}

if (typeof window !== "undefined") {
  window.ProseBlocks = { enhance, highlightCode, copyText };
}
