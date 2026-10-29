"use strict";

// Which controls the user presses, and which hover texts they stop on (SPEC UI-45), so a control used rarely
// can move out of the way and one never used can go. A control is named by the part of the page it sits in and
// what it says: `work/row chip "To-do"`. Words that differ per item (an answer, a title) are left out of the
// name, so every step's answer button counts as one control; the last words seen go along as its sample.
// Once a day, each control the page shows counts as seen, so the report can name those never pressed.
// Counts go to Cockpit in batches every 15 s and when the page is hidden.

(() => {
  const CONTROLS = "button, a[href], summary, select, input[type=checkbox], input[type=radio], [role=button], [data-tip], [data-tip-card]";
  const PRESSABLE = "button, a[href], summary, select, input[type=checkbox], input[type=radio], [role=button]";
  // The parts of the page a control is named by, nearest first.
  const PARTS = ".card, .row, .side-row, .tip, dialog, section[id], aside[id], header, nav, [id]";
  const SEND_MS = 15e3;
  const SEEN_MS = 60e3;
  // A hover text shown this long was read, not passed over on the way elsewhere.
  const READ_MS = 700;
  const page = location.pathname;

  const counts = new Map();
  const seenToday = new Set();
  let seenDay = "";

  function words(el) {
    const said = el.getAttribute("aria-label") || (el.dataset.tip || "").split("\n")[0] || el.textContent || "";
    return said.replace(/\s+/g, " ").trim();
  }

  function partName(el) {
    const names = [];
    for (let part = el.parentElement && el.parentElement.closest(PARTS); part && names.length < 2;
      part = part.parentElement && part.parentElement.closest(PARTS)) {
      names.unshift(part.id || part.classList[0] || part.tagName.toLowerCase());
      if (part.id) break;
    }
    return names.join("/") || "page";
  }

  // Classes that say how a control looks, not which it is.
  const LOOKS = new Set(["button", "small", "ghost", "icon-only", "phone-only", "active", "on"]);
  // Lists of items and answers: the words there are the item's own, so they do not name the control.
  const OWN_WORDS = ".row, .side-row, .answers, .prose, .row-body, .task-body, .hist-body";

  function named(el, said) {
    if (el.classList.contains("icon-only")) return true;
    if (!el.matches(PRESSABLE) || el.closest(OWN_WORDS)) return false;
    if (el.matches("a") && !el.closest("header, nav")) return false;
    return said.split(" ").length <= 3 && said.length <= 32;
  }

  function nameOf(el) {
    const said = words(el);
    const kind = el.dataset.use || [...el.classList].find((name) => !LOOKS.has(name)) || el.tagName.toLowerCase();
    const label = named(el, said) ? ` "${said.replace(/\d+/g, "#")}"` : "";
    return { control: `${partName(el)} ${kind}${label}`, sample: said.slice(0, 80) };
  }

  function count(el, kind) {
    const { control, sample } = nameOf(el);
    const key = `${kind}\n${control}`;
    const entry = counts.get(key) || { control, kind, count: 0, sample };
    entry.count += 1;
    entry.sample = sample;
    counts.set(key, entry);
  }

  function noteSeen() {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== seenDay) { seenDay = day; seenToday.clear(); }
    for (const el of document.querySelectorAll(CONTROLS)) {
      if (!el.getClientRects().length) continue;
      const { control } = nameOf(el);
      if (seenToday.has(control)) continue;
      seenToday.add(control);
      count(el, "seen");
    }
  }

  function send() {
    if (!counts.size) return;
    const uses = [...counts.values()].slice(0, 500);
    for (const use of uses) counts.delete(`${use.kind}\n${use.control}`);
    fetch("/api/control-uses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page, uses }),
      keepalive: true,
    }).then((answer) => {
      if (!answer.ok) throw new Error(`control uses: Cockpit answered ${answer.status}`);
    }).catch((error) => { if (window.logError) window.logError(error, "control uses"); });
  }

  const picking = () => document.body.classList.contains("picking");

  document.addEventListener("click", (event) => {
    if (!event.isTrusted || picking() || !(event.target instanceof Element)) return;
    const el = event.target.closest(PRESSABLE);
    if (el) count(el, "press");
  }, true);

  // motion.js tells when a hover text shows and hides.
  let shown = null;
  document.addEventListener("cockpit:tip", (event) => {
    const { el, open } = event.detail;
    if (open) { shown = { el, at: performance.now() }; return; }
    if (shown && performance.now() - shown.at >= READ_MS && !picking()) count(shown.el, "hover");
    shown = null;
  });

  setInterval(noteSeen, SEEN_MS);
  setTimeout(noteSeen, 5e3);
  setInterval(send, SEND_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") send(); });
})();
