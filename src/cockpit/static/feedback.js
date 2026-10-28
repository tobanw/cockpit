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
  const PICKABLE = "input, textarea, select, button, a, summary, h1, h2, h3, p, li, th, td, tr, table, section, article, details, blockquote, pre, iframe, "
    + ".hint, .row-name, .row-meta, .spend-readout, .meter, .req, .seg, [data-time]";
  // The feedback key can be picked too (SPEC FEEDBACK-7): while picking, the bar's Stop, Escape and F stop.
  const CONTROLS = "#pick-bar, #pick-box, #feedback-menu";
  const PAGE = location.pathname.replace(/\/+$/, "") || "/";
  const DRAFT_KEY = `cockpit:feedback:${PAGE}`;
  // `guess`: the last pick's click, {x, y, parts, index}: the guesses at that spot and the one shown (pick.js).
  const ui = { picking: false, pick: null, guess: null, since: null, sending: false };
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

  // The page's own toast when it has one (the Spec page), else one of this script's. `link`: {label, href}
  // for a link after the words, or null.
  function toast(text, fail, link) {
    let el = document.getElementById("toast");
    if (!el) {
      el = h("div", { id: "toast", class: "toast", role: "status", hidden: true });
      document.body.append(el);
    }
    el.replaceChildren(...[fail && icon("alert"), h("span", { text }), link && h("a", { href: link.href, text: link.label })].filter(Boolean));
    el.className = fail ? "toast fail" : "toast";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, TOAST_MS);
  }

  // An action a closed or reloaded page left behind that Cockpit did not take after all (errors.js, CODE-5): the
  // toast says so, and words from this page's box go back into it.
  addEventListener("cockpit:not-sent", (event) => {
    const { words, message } = event.detail;
    if (words && words.store === DRAFT_KEY) {
      event.preventDefault();
      // A box open on another part keeps its own words and part; these stay in the notice.
      if (ui.pick) { toast(`Not sent from the page you left: ${event.detail.reason}. It said: ${words.text}`, true, null); return; }
      putBack(words.text);
    }
    toast(message, true, null);
  });

  // Puts words that did not go at the top of the box, above what the user wrote since, also in an open box.
  function putBack(text) {
    const open = box.querySelector("textarea");
    const now = open ? open.value : draft;
    if (now.includes(text.trim())) return;
    saveDraft(now.trim() ? `${text.trim()}\n\n${now}` : text);
    if (open) open.value = draft;
  }

  // Signed out while sending: the words go back into the box before the sign-in, so they wait there after it.
  function keepForSignIn(sent) {
    putBack(sent);
    location.href = "/auth/google";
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
  }, icon("feedback"), h("span", { class: "feedback-count", hidden: true }));
  // On a phone the header has no room for the key; the brand menu holds it instead (UI-20).
  const entry = h("button", {
    id: "feedback-menu", class: "phone-only", type: "button",
    onclick: (event) => { event.target.closest("details").open = false; startPicking(); },
  }, h("span", { class: "menu-label" }, icon("feedback"), "Feedback on a part of the page",
    h("span", { class: "feedback-count", hidden: true })));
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

  // The feedback no sweep has read yet, as a number on the key and its menu entry (SPEC FEEDBACK-9), as on the
  // Cockpit page: read when the page opens, each minute and on coming back to it while it shows, and after each
  // feedback sent from it.
  async function showCount() {
    let count;
    try {
      const response = await fetch("/api/feedback", { credentials: "same-origin" });
      if (!response.ok) throw new Error(`Cockpit answered ${response.status}`);
      count = (await response.json()).length;
    } catch (error) {
      logError("reading the unread feedback", error);
      return;
    }
    key.classList.toggle("counted", count > 0);
    for (const el of document.querySelectorAll(".feedback-count")) {
      el.hidden = count === 0;
      el.textContent = count || "";
    }
    key.title = count > 0 ? `Feedback on a part of the page\nYour notes waiting for a sweep to pick them up: ${count}` : "Feedback on a part of the page";
  }
  showCount();
  setInterval(() => { if (!document.hidden) showCount(); }, 60e3);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) showCount(); });

  function startPicking() {
    ui.picking = true;
    ui.since = ui.since || Date.now();
    document.body.classList.add("picking");
    key.classList.add("on");
    renderBar();
    bar.hidden = false;
  }

  // Once a part is picked, the bar says that a click on the same spot tries the next guess there.
  function renderBar() {
    const tap = TOUCH.matches ? "Tap" : "Click";
    bar.replaceChildren(
      icon("pick"),
      h("span", { text: ui.pick ? `${tap} it again for another guess` : `${tap} the part your feedback is about` }),
      h("button", {
        class: "button small ghost whole-page", type: "button", title: "The whole page\nComment on everything at once.",
        onclick: () => choosePick(document.body, document.body),
      }, icon("wider"), h("span", { class: "label", text: "Whole page" })),
      h("button", { class: "button small ghost", type: "button", onclick: stopPicking }, TOUCH.matches ? "Stop" : "Stop (Esc)"));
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
    if (el === document.body) return { el, target: `page:${PAGE}/whole page`, quote: "", words: "" };
    const area = el.closest("[id]");
    const parts = [PAGE, area ? area.id : "page"];
    const kind = [...el.classList].find((name) => !name.startsWith("pick-")) || el.tagName.toLowerCase();
    if (el !== area) parts.push(kind);
    const text = Pick.words(el).replace(/\s+/g, " ").trim();
    // `words`: the whole passage, for a writing example (the server takes up to 20,000 characters).
    return { el, target: `page:${parts.join("/")}`, quote: clip(text, 2000), words: clip(text, 20000) };
  }

  // `from`: the part the user clicked. Wider and Narrower keep it, so Narrower can step back toward it.
  // Feedback mode stays on until the user writes, so a click on the same spot tries the next guess there.
  function choosePick(el, from) {
    if (ui.pick) ui.pick.el.classList.remove("pick-chosen");
    ui.pick = { ...pickTarget(el), from };
    el.classList.add("pick-chosen");
    markHover(null);
    if (ui.picking) renderBar();
    renderPick();
    box.querySelector("textarea").focus();
  }

  // Wider: the part around the picked one, and last the whole page (FEEDBACK-4). Narrower: the next part
  // inside it on the way back to the part the user clicked. Each is null where the way ends, and each step
  // changes the outline the user sees (pick.js).
  function widerPart(pick) {
    return pick.el === document.body ? null : Pick.around(pick.el, PICKABLE);
  }

  function narrowerPart(pick) {
    return Pick.toward(pick.el, pick.from, PICKABLE);
  }

  // A step works while the page still shows the part; the page redraws its numbers every minute.
  function stepPick(part) {
    if (part && part.isConnected) { choosePick(part, ui.pick.from); return; }
    toast("The page redrew since you picked; pick the part again", true, null);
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
    if (!text) { toast("Write the feedback first", true, null); return; }
    if (ui.sending) return;
    ui.sending = true;
    const seconds = Math.round((Date.now() - (ui.since || Date.now())) / 1000);
    const sent = draft;
    saveDraft("");
    closePick();
    toast("Feedback saved; a sweep reads it within minutes", false, null);
    try {
      const { response, data } = await sendAction("/api/feedback", {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, seconds, target: pick.target, quote: pick.quote, step_id: null, item_id: null }),
      }, TRY_MS, { store: DRAFT_KEY, key: null, text: sent });
      if (response.status === 401) { keepForSignIn(sent); return; }
      if (!response.ok) throw Object.assign(new Error(data.detail || `Cockpit answered ${response.status}`), { status: response.status });
      showCount();
    } catch (error) {
      logError("saving feedback", error);
      // The box of another part, picked since, keeps its own words and part; this one's words stay in the notice.
      if (ui.pick) { toast(`Feedback not saved: ${error.message}. It said: ${text}`, true, null); return; }
      putBack(sent);
      ui.since = Date.now() - seconds * 1000;
      if (pick.el.isConnected) pick.el.classList.add("pick-chosen");
      ui.pick = pick;
      renderPick();
      toast(`Feedback not saved: ${error.message}`, true, null);
    } finally {
      ui.sending = false;
    }
  }

  // Good writing and Hard to understand (SPEC FEEDBACK-8): the picked part is kept as an example of writing to
  // reproduce (`verdict` good) or to avoid (bad), with the words the user saw and the box's words, if any, as the
  // note on why. The box closes at once; if the server refuses, it opens again with the words and the part.
  async function markWriting(verdict) {
    const name = verdict === "good" ? "good writing" : "hard to understand";
    const pick = ui.pick;
    if (ui.sending) return;
    ui.sending = true;
    const sent = draft;
    saveDraft("");
    closePick();
    if (ui.picking) stopPicking();
    try {
      const { response, data } = await sendAction("/api/writing", {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          verdict, kind: "part", target: pick.target, quote: pick.words, note: sent.trim(),
          step_id: null, item_id: null, page_id: null, session_id: null,
        }),
      }, TRY_MS, sent.trim() ? { store: DRAFT_KEY, key: null, text: sent } : null);
      if (response.status === 401) { keepForSignIn(sent); return; }
      if (!response.ok) throw Object.assign(new Error(data.detail || `Cockpit answered ${response.status}`), { status: response.status });
      toast(`Saved as ${name}`, false, { label: "See all", href: "/writing" });
    } catch (error) {
      logError(`saving ${name}`, error);
      // The box of another part, picked since, keeps its own words and part; this one's note stays in the notice.
      if (ui.pick) { toast(`Not saved as ${name}: ${error.message}${sent.trim() ? `. Its note said: ${sent.trim()}` : ""}`, true, null); return; }
      if (sent.trim()) putBack(sent);
      if (pick.el.isConnected) pick.el.classList.add("pick-chosen");
      ui.pick = pick;
      renderPick();
      toast(`Not saved as ${name}: ${error.message}`, true, null);
    } finally {
      ui.sending = false;
    }
  }

  function renderPick() {
    const pick = ui.pick;
    if (!pick) { box.hidden = true; box.replaceChildren(); return; }
    const area = h("textarea", { rows: 3, placeholder: "What should change here?" });
    area.value = draft;
    area.addEventListener("input", () => {
      saveDraft(area.value);
      if (ui.picking) stopPicking();
    });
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
      h("div", { class: "pick-head" }, h("span", { class: "kind-chip note" }, icon("feedback"), h("span", { text: "Feedback" })),
        h("strong", { text: "on" }), h("span", { class: "meta", text: pick.target.replace(/^page:/, "") })),
      h("p", { class: "pick-kind", text: "A note for the next sweep, not a tracked item." }),
      preview(pick, whole),
      area,
      h("div", { class: "actions" },
        h("button", { class: "button", type: "button", title: `Send the feedback${TOUCH.matches ? "" : " (Ctrl+Enter)"}`, onclick: sendPick }, icon("send"), "Send"),
        whole ? narrowerPart(pick) && narrower : [wider, narrower],
        h("button", { class: "button ghost", type: "button", title: "Pick another part of the page", onclick: startPicking },
          icon("pick"), h("span", { class: "label", text: "Pick again" })),
        h("button", { class: "button ghost close icon-only", type: "button", title: "Close; the draft stays", "aria-label": "Close; the draft stays", onclick: closePick }, icon("x"))),
      !whole && h("div", { class: "pick-writing" },
        h("span", { class: "meta", text: "Keep as an example of" }),
        h("button", { class: "button small ghost", type: "button", onclick: () => markWriting("good"),
          title: "Good writing\nKeep this as an example of good writing; your words above say why." },
        icon("star"), "Good writing"),
        h("button", { class: "button small ghost", type: "button", onclick: () => markWriting("bad"),
          title: "Hard to understand\nKeep this as an example of writing to avoid; your words above say what made it hard." },
        icon("unclear"), "Hard to understand")),
    ].filter(Boolean));
    box.hidden = false;
  }

  // The picked part as the user sees it, scaled into the box where it fits (pick.js), with its words under a
  // copy too small to read; else its words.
  function preview(pick, whole) {
    const copy = Pick.copy(pick.el, Math.min(408, window.innerWidth - 64), 140);
    if (copy) {
      // Set through the style object: the page's content policy drops style attributes.
      const frame = h("div", { class: "pick-preview" }, copy);
      frame.style.setProperty("--ground", Pick.ground(pick.el));
      if (!copy.classList.contains("small") || !pick.quote) return frame;
      return h("div", { class: "pick-shown" }, frame, h("blockquote", { class: "pick-quote", text: clip(pick.quote, 300) }));
    }
    if (pick.quote) return h("blockquote", { class: "pick-quote", text: clip(pick.quote, 300) });
    return !whole && h("p", { class: "hint", text: "This part has no text." });
  }

  // F starts and stops picking, Escape stops it or closes the box. These run before the page's own keys,
  // so the Spec page's Escape (which closes its editors) waits while feedback mode has it.
  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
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
  // click before any button, link or row sees it. The picker's own controls work as usual. A click within
  // 8 px of the last one takes the next of that spot's guesses (pick.js); one elsewhere starts over. A click
  // from the keyboard has no spot: it picks the focused control, and again on the same one takes the next guess.
  document.addEventListener("click", (event) => {
    if (!ui.picking || event.target.closest(CONTROLS)) return;
    const keyboard = event.detail === 0;
    const first = keyboard ? event.target.closest(PICKABLE) : Pick.at(event.clientX, event.clientY, PICKABLE, CONTROLS);
    if (!first) return;
    event.preventDefault();
    event.stopPropagation();
    const last = ui.guess;
    const same = last && (keyboard ? last.target === event.target : !last.target && Math.hypot(event.clientX - last.x, event.clientY - last.y) <= 8);
    const again = same && last.parts.every((part) => part.isConnected);
    if (again) last.index = (last.index + 1) % last.parts.length;
    else ui.guess = { x: event.clientX, y: event.clientY, target: keyboard ? event.target : null, parts: Pick.guesses(first, PICKABLE), index: 0 };
    const el = ui.guess.parts[ui.guess.index];
    choosePick(el, el);
  }, true);

  // While picking, a press on the page neither moves the focus (an input box would take it) nor starts a
  // selection; the click that follows picks.
  document.addEventListener("mousedown", (event) => {
    if (ui.picking && !event.target.closest(CONTROLS)) event.preventDefault();
  }, true);

  // The mark follows the pointer once a frame: a disabled control lets the pointer through, so moving onto
  // one brings no pointerover.
  let hoverFrame = 0;
  document.addEventListener("pointermove", (event) => {
    if (!ui.picking || event.pointerType === "touch") return;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = requestAnimationFrame(() => { if (ui.picking) markHover(Pick.at(event.clientX, event.clientY, PICKABLE, CONTROLS)); });
  });
})();
