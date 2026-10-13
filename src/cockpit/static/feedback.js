"use strict";

// Feedback mode on Cockpit's other tabs (SPEC FEEDBACK-6): Usage, Briefing, Spec and Skills. As on the Cockpit
// page (app.js, FEEDBACK-3 and FEEDBACK-4), the user presses the Feedback key or F, clicks any part of the page and
// says what should change. The feedback names the tab and the part (`page:/usage/spend-sessions/td`) and quotes
// what the part said, so the reader knows what the user meant after the page changes. This script adds the key, its
// entry in the phone menu, the bar and the box to the page; style.css styles them as on the Cockpit page. It is
// app.js's picker without what only that page has: the step timer the feedback holds and the Add box.
(() => {
  const { icon } = Icons;
  const TOUCH = window.matchMedia("(hover: none)");
  const TOAST_MS = 7000;
  // What a pick lands on: the nearest of these around the element under the pointer.
  const PICKABLE = "button, a, summary, h1, h2, h3, p, li, th, td, tr, table, section, article, details, blockquote, pre, "
    + ".hint, .row-name, .row-meta, .spend-readout, .meter, .req, .seg, [data-time]";
  const CONTROLS = "#pick-bar, #pick-box, #feedback-mode, #feedback-menu";
  const PAGE = location.pathname.replace(/\/+$/, "") || "/";
  const DRAFT_KEY = `cockpit:feedback:${PAGE}`;
  const ui = { picking: false, pick: null, since: null, sending: false };
  let hovered = null;
  let toastTimer = 0;

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (name === "class") el.className = value;
      else if (name === "text") el.textContent = value;
      else if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
      else el.setAttribute(name, value === true ? "" : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  // The draft outlives a reload; private windows and blocked storage keep it in this tab only.
  let draft = "";
  try { draft = localStorage.getItem(DRAFT_KEY) || ""; } catch { /* storage blocked */ }
  function saveDraft(text) {
    draft = text;
    try { if (text) localStorage.setItem(DRAFT_KEY, text); else localStorage.removeItem(DRAFT_KEY); } catch { /* storage blocked */ }
  }

  function clip(text, length) {
    return text.length > length ? `${text.slice(0, length - 1)}…` : text;
  }

  // The page's own toast when it has one (the Spec page), else one of this script's.
  function toast(text, fail) {
    let el = document.getElementById("toast");
    if (!el) {
      el = h("div", { id: "toast", class: "toast", role: "status", hidden: true });
      document.body.append(el);
    }
    el.replaceChildren(...[fail && icon("alert"), h("span", { text })].filter(Boolean));
    el.className = fail ? "toast fail" : "toast";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, TOAST_MS);
  }

  function markHover(el) {
    if (hovered) hovered.classList.remove("pick-hover");
    hovered = el;
    if (el) el.classList.add("pick-hover");
  }

  const key = h("button", {
    id: "feedback-mode", class: "button icon-only", type: "button", "data-key": "F",
    title: "Feedback on a part of the page", "aria-label": "Feedback on a part of the page",
    onclick: () => (ui.picking ? stopPicking() : startPicking()),
  }, icon("feedback"));
  // On a phone the header has no room for the key; the brand menu holds it instead (UI-20).
  const entry = h("button", {
    id: "feedback-menu", class: "phone-only", type: "button",
    onclick: (event) => { event.target.closest("details").open = false; startPicking(); },
  }, h("span", { class: "menu-label" }, icon("feedback"), "Feedback on a part of the page"));
  const bar = h("div", { id: "pick-bar", class: "pick-bar", hidden: true });
  const box = h("div", { id: "pick-box", class: "pick-box", hidden: true });

  const header = document.querySelector("header.top .top-inner");
  let right = header.querySelector(".top-right");
  if (!right) {
    right = h("div", { class: "top-right" });
    header.append(right);
  }
  // The key stands in a tray as on the Cockpit page, where Update and the sweep's menu share it (UI-31).
  right.prepend(h("div", { class: "key-tray" }, key));
  document.querySelector(".brand-menu .menu-list").prepend(entry);
  document.body.append(bar, box);

  function startPicking() {
    ui.picking = true;
    ui.since = ui.since || Date.now();
    document.body.classList.add("picking");
    key.classList.add("on");
    bar.replaceChildren(
      icon("pick"),
      h("span", { text: `${TOUCH.matches ? "Tap" : "Click"} the part your feedback is about` }),
      h("button", {
        class: "button small ghost whole-page", type: "button", title: "The whole page\nComment on everything at once.",
        onclick: () => choosePick(document.body, document.body),
      }, icon("wider"), h("span", { class: "label", text: "Whole page" })),
      h("button", { class: "button small ghost", type: "button", onclick: stopPicking }, TOUCH.matches ? "Stop" : "Stop (Esc)"));
    bar.hidden = false;
  }

  function stopPicking() {
    ui.picking = false;
    document.body.classList.remove("picking");
    key.classList.remove("on");
    bar.hidden = true;
    markHover(null);
    // Leaving feedback mode without a part ends the feedback's time.
    if (!ui.pick) ui.since = null;
  }

  // Where the part is: the tab, the nearest named area around it, and the part's kind.
  function pickTarget(el) {
    if (el === document.body) return { el, target: `page:${PAGE}/whole page`, quote: "" };
    const area = el.closest("[id]");
    const parts = [PAGE, area ? area.id : "page"];
    const kind = [...el.classList].find((name) => !name.startsWith("pick-")) || el.tagName.toLowerCase();
    if (el !== area) parts.push(kind);
    const text = el.innerText || el.getAttribute("aria-label") || el.title || "";
    return { el, target: `page:${parts.join("/")}`, quote: clip(text.replace(/\s+/g, " ").trim(), 2000) };
  }

  // `from`: the part the user clicked. Wider and Narrower keep it, so Narrower can step back toward it.
  function choosePick(el, from) {
    if (ui.pick) ui.pick.el.classList.remove("pick-chosen");
    ui.pick = { ...pickTarget(el), from };
    el.classList.add("pick-chosen");
    stopPicking();
    renderPick();
    box.querySelector("textarea").focus();
  }

  // Wider: the part around the picked one, and last the whole page (FEEDBACK-4). Narrower: the next part
  // inside it on the way back to the part the user clicked. Each is null where the way ends.
  function partAround(el) {
    return (el.parentElement && el.parentElement.closest(PICKABLE)) || document.body;
  }

  function widerPart(pick) {
    return pick.el === document.body ? null : partAround(pick.el);
  }

  function narrowerPart(pick) {
    if (pick.el === pick.from || !pick.el.contains(pick.from)) return null;
    let part = pick.from;
    while (partAround(part) !== pick.el) part = partAround(part);
    return part;
  }

  // A step works while the page still shows the part; the page redraws its numbers every minute.
  function stepPick(part) {
    if (part && part.isConnected) { choosePick(part, ui.pick.from); return; }
    toast("The page redrew since you picked; pick the part again", true);
    startPicking();
  }

  // The draft stays when the box closes, so a comment survives picking another part; its time ends.
  function closePick() {
    if (ui.pick) ui.pick.el.classList.remove("pick-chosen");
    ui.pick = null;
    ui.since = null;
    renderPick();
  }

  // The box closes at once; if the server refuses, it opens again with the words and the part.
  async function sendPick() {
    const pick = ui.pick;
    const text = draft.trim();
    if (!text) { toast("Write the feedback first", true); return; }
    if (ui.sending) return;
    ui.sending = true;
    const seconds = Math.round((Date.now() - (ui.since || Date.now())) / 1000);
    const sent = draft;
    saveDraft("");
    closePick();
    toast("Feedback saved; a sweep reads it within minutes");
    try {
      const response = await fetch("/api/feedback", {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, seconds, target: pick.target, quote: pick.quote, step_id: null, item_id: null }),
      });
      if (response.status === 401) { location.href = "/auth/google"; return; }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || `Cockpit answered ${response.status}`);
    } catch (error) {
      saveDraft(sent);
      ui.since = Date.now() - seconds * 1000;
      if (pick.el.isConnected) pick.el.classList.add("pick-chosen");
      ui.pick = pick;
      renderPick();
      toast(`Feedback not saved: ${error.message}`, true);
    } finally {
      ui.sending = false;
    }
  }

  function renderPick() {
    const pick = ui.pick;
    if (!pick) { box.hidden = true; box.replaceChildren(); return; }
    const area = h("textarea", { rows: 3, placeholder: "What should change here?" });
    area.value = draft;
    area.addEventListener("input", () => saveDraft(area.value));
    area.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendPick(); }
    });
    const whole = pick.el === document.body;
    const wider = h("button", {
      class: "button ghost", type: "button", title: "Wider\nComment on the part around this one; last, the whole page.",
      disabled: !widerPart(pick), onclick: () => stepPick(widerPart(ui.pick)),
    }, icon("wider"), h("span", { class: "label", text: "Wider" }));
    const narrower = h("button", {
      class: "button ghost", type: "button", title: "Narrower\nComment on the part inside this one, back toward the one you picked.",
      disabled: !narrowerPart(pick), onclick: () => stepPick(narrowerPart(ui.pick)),
    }, icon("narrower"), h("span", { class: "label", text: "Narrower" }));
    box.replaceChildren(...[
      h("div", { class: "pick-head" }, h("strong", { text: "Feedback on" }), h("span", { class: "meta", text: pick.target.replace(/^page:/, "") })),
      pick.quote
        ? h("blockquote", { class: "pick-quote", text: clip(pick.quote, 300) })
        : !whole && h("p", { class: "hint", text: "This part has no text." }),
      area,
      h("div", { class: "actions" },
        h("button", { class: "button", type: "button", title: `Send the feedback${TOUCH.matches ? "" : " (Ctrl+Enter)"}`, onclick: sendPick }, icon("send"), "Send"),
        whole ? narrowerPart(pick) && narrower : [wider, narrower],
        h("button", { class: "button ghost", type: "button", title: "Pick another part of the page", onclick: startPicking },
          icon("pick"), h("span", { class: "label", text: "Pick again" })),
        h("button", { class: "button ghost close icon-only", type: "button", title: "Close; the draft stays", "aria-label": "Close; the draft stays", onclick: closePick }, icon("x"))),
    ].filter(Boolean));
    box.hidden = false;
  }

  // F starts and stops picking, Escape stops it or closes the box. These run before the page's own keys,
  // so the Spec page's Escape (which closes its editors) waits while feedback mode has it.
  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    const typing = Boolean(event.target.closest && event.target.closest("input, textarea, select, [contenteditable]"));
    // Escape in one of the page's own boxes is the page's; in the feedback box or outside any box it is this one's.
    if (event.key === "Escape" && (ui.picking || (ui.pick && (box.contains(event.target) || !typing)))) {
      event.preventDefault();
      event.stopPropagation();
      if (ui.picking) stopPicking(); else closePick();
      return;
    }
    if (typing) return;
    if (event.key === "f") {
      event.preventDefault();
      if (ui.picking) stopPicking(); else startPicking();
    }
  }, true);

  // While picking, a click picks the part instead of acting on it: it runs first (capture) and stops the
  // click before any button, link or row sees it. The picker's own controls work as usual.
  document.addEventListener("click", (event) => {
    if (!ui.picking || event.target.closest(CONTROLS)) return;
    const el = event.target.closest(PICKABLE);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    choosePick(el, el);
  }, true);

  document.addEventListener("pointerover", (event) => {
    if (!ui.picking) return;
    const el = event.target.closest(PICKABLE);
    markHover(el && !el.closest(CONTROLS) ? el : null);
  });
})();
