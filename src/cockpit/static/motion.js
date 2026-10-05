"use strict";

// How Cockpit's pages move, for the board and the spec page. Loaded before
// app.js and spec.js. It gives every `title` one custom tooltip (with the exact
// local time for elements that carry `data-time`), presses buttons, opens menus
// and toasts with a short entrance, and animates steps and rows when a redraw
// adds, removes or reorders them: app.js wraps its redraw in Motion.redraw().
// Only transform and opacity move, plus the height of a row that expands.
// Durations mirror the tokens in motion.css.

(() => {
  const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
  const PRESS_MS = 120;
  const POP_MS = 180;
  const MOVE_MS = 240;
  const EXIT_MS = 150;
  const TIP_DELAY_MS = 400;
  // Within this long after a tooltip closes, the next one opens at once and without animation.
  const TIP_SKIP_MS = 300;
  const TIP_TOUCH_MS = 5000;
  // A redraw this soon after a key press (d/x/z, Enter, typing) happens without animation.
  const KEY_QUIET_MS = 2000;
  // More moves than this in one redraw: the redraw shows at once.
  const MOVE_LIMIT = 80;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const reduced = () => reducedMotion.matches;
  const picking = () => document.body.classList.contains("picking");

  // Tooltip

  const TIPPED = "[data-tip], [data-time]";
  // On a touch screen a tap on a tipped element outside these shows its tooltip.
  // Controls act instead; a row head opens its row, whose body repeats the rank
  // and times with their own tooltips.
  const ACTING = "button, a, summary, input, select, textarea, label, .row-head";
  const GAP = 6;
  const EDGE = 8;

  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("aria-hidden", "true");
  tip.hidden = true;
  document.body.append(tip);

  let tipFor = null;
  let tipVia = "";
  let tipTimer = 0;
  let tipPending = null;
  let tipHiddenAt = -Infinity;
  let pointerAt = null;
  let pointerType = "mouse";
  let tapHadTip = null;

  // The native tooltip never shows: its text moves to data-tip, and screen readers keep it as a description.
  function moveTitle(el) {
    const title = el.getAttribute("title");
    if (title === null) return;
    el.removeAttribute("title");
    if (title) {
      el.dataset.tip = title;
      el.setAttribute("aria-description", title);
    } else {
      delete el.dataset.tip;
      el.removeAttribute("aria-description");
    }
    if (el === tipFor) showTip(el, tipVia, true);
  }

  function tipTarget(node) {
    if (!(node instanceof Element)) return null;
    const titled = node.closest("[title]");
    if (titled) moveTitle(titled);
    return node.closest(TIPPED);
  }

  function exactTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const options = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
    if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
    return date.toLocaleString([], options);
  }

  function fillTip(el) {
    const parts = [];
    if (el.dataset.tip) parts.push(Object.assign(document.createElement("span"), { className: "tip-text", textContent: el.dataset.tip }));
    const time = el.dataset.time ? exactTime(el.dataset.time) : "";
    if (time) parts.push(Object.assign(document.createElement("span"), { className: "tip-time", textContent: time }));
    tip.replaceChildren(...parts);
    return parts.length > 0;
  }

  // Above the element, or below it when there is no room; kept inside the window.
  function placeTip(el) {
    tip.style.left = "0px";
    tip.style.top = "0px";
    const box = tip.getBoundingClientRect();
    const target = el.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    let top = target.top - GAP - box.height;
    const below = top < EDGE;
    if (below) top = target.bottom + GAP;
    top = Math.max(EDGE, Math.min(top, height - EDGE - box.height));
    const center = target.left + target.width / 2;
    const left = Math.max(EDGE, Math.min(center - box.width / 2, width - EDGE - box.width));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.transformOrigin = `${Math.round(center - left)}px ${below ? "0" : "100%"}`;
    return below;
  }

  function showTip(el, via, quick) {
    clearTimeout(tipTimer);
    tipPending = null;
    const instant = quick || tipFor !== null || performance.now() - tipHiddenAt < TIP_SKIP_MS;
    if (!fillTip(el)) { hideTip(); return; }
    tipFor = el;
    tipVia = via;
    for (const animation of tip.getAnimations()) animation.cancel();
    tip.hidden = false;
    const below = placeTip(el);
    if (!instant) {
      tip.animate(reduced()
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 0, transform: `translateY(${below ? -3 : 3}px) scale(.97)` }, { opacity: 1, transform: "none" }],
      { duration: POP_MS - 40, easing: EASE_OUT });
    }
    if (via === "touch") tipTimer = setTimeout(hideTip, TIP_TOUCH_MS);
  }

  function hideTip() {
    clearTimeout(tipTimer);
    tipPending = null;
    if (!tipFor) return;
    tipFor = null;
    tipVia = "";
    tip.hidden = true;
    tipHiddenAt = performance.now();
  }

  // A redraw replaced the element under the tooltip: follow its replacement under the pointer.
  function reanchorTip() {
    const under = tipVia === "hover" && pointerAt && document.elementFromPoint(pointerAt.x, pointerAt.y);
    const el = under && tipTarget(under);
    if (el) showTip(el, "hover", true);
    else hideTip();
  }

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    pointerAt = { x: event.clientX, y: event.clientY };
    const el = tipTarget(event.target);
    if (!el || el === tipFor || el === tipPending) return;
    clearTimeout(tipTimer);
    if (tipFor || performance.now() - tipHiddenAt < TIP_SKIP_MS) { showTip(el, "hover", false); return; }
    tipPending = el;
    tipTimer = setTimeout(() => { if (tipPending === el && el.isConnected) showTip(el, "hover", false); }, TIP_DELAY_MS);
  });

  document.addEventListener("pointerout", (event) => {
    if (event.pointerType === "touch") return;
    const el = tipTarget(event.target);
    if (!el || (event.relatedTarget instanceof Node && el.contains(event.relatedTarget))) return;
    if (el === tipPending) { clearTimeout(tipTimer); tipPending = null; }
    if (el === tipFor && tipVia === "hover") hideTip();
  });

  document.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "touch") pointerAt = { x: event.clientX, y: event.clientY };
  }, { passive: true });

  document.addEventListener("pointerdown", (event) => {
    pointerType = event.pointerType;
    tapHadTip = tipFor;
    hideTip();
  }, true);

  // On a touch screen a tap on an informing element shows its tooltip and a second
  // tap closes it. The tap still reaches the page (the spec page selects the block).
  document.addEventListener("click", (event) => {
    if (pointerType !== "touch" || picking()) return;
    const el = tipTarget(event.target);
    if (el && !el.closest(ACTING) && el !== tapHadTip) showTip(el, "touch", false);
  });

  document.addEventListener("focusin", (event) => {
    const el = event.target;
    if (!(el instanceof Element)) return;
    moveTitle(el);
    if (el.matches(TIPPED) && el.matches(":focus-visible")) showTip(el, "focus", false);
  });

  document.addEventListener("focusout", (event) => {
    if (tipVia === "focus" && event.target === tipFor) hideTip();
  });

  document.addEventListener("keydown", (event) => { if (event.key === "Escape") hideTip(); });
  window.addEventListener("scroll", hideTip, { capture: true, passive: true });
  window.addEventListener("resize", hideTip);
  window.addEventListener("blur", hideTip);

  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") { moveTitle(record.target); continue; }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        moveTitle(node);
        for (const el of node.querySelectorAll("[title]")) moveTitle(el);
      }
    }
    if (tipFor && !tipFor.isConnected) reanchorTip();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["title"] });
  for (const el of document.body.querySelectorAll("[title]")) moveTitle(el);

  // Press: buttons sink a little while held.

  const PRESSABLE = ".button, .seg button, .menu-list button, .toast button";

  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || reduced() || !(event.target instanceof Element)) return;
    const el = event.target.closest(PRESSABLE);
    if (!el || el.matches(":disabled")) return;
    const down = el.animate([{ scale: "1" }, { scale: ".97" }], { duration: PRESS_MS, easing: EASE_OUT, fill: "forwards" });
    const release = () => {
      for (const type of ["pointerup", "pointercancel", "pointerleave"]) el.removeEventListener(type, release);
      const from = getComputedStyle(el).scale;
      down.cancel();
      el.animate([{ scale: from === "none" ? "1" : from }, { scale: "1" }], { duration: PRESS_MS, easing: EASE_OUT });
    };
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(type, release);
  }, { passive: true });

  // Menus and <details>

  // The entrance plays only when Fela opens a menu, not when a redraw rebuilds one open.
  const opening = new WeakSet();

  document.addEventListener("click", (event) => {
    const summary = event.target instanceof Element && event.target.closest("summary");
    const details = summary && summary.parentElement;
    if (!(details instanceof HTMLDetailsElement) || picking()) return;
    opening.add(details);
    // motion.css clips a section's content while it grows.
    if (!details.open && !details.classList.contains("menu")) {
      details.classList.add("motion-opening");
      setTimeout(() => details.classList.remove("motion-opening"), MOVE_MS + 60);
    }
  }, true);

  document.addEventListener("toggle", (event) => {
    const details = event.target;
    if (!opening.has(details)) return;
    opening.delete(details);
    if (details.open && details.classList.contains("menu")) popMenu(details);
  }, true);

  function popMenu(details) {
    const summary = details.querySelector(":scope > summary");
    const list = summary && summary.nextElementSibling;
    if (!list) return;
    const box = list.getBoundingClientRect();
    const anchor = summary.getBoundingClientRect();
    const x = Math.abs(box.right - anchor.right) < Math.abs(box.left - anchor.left) ? "right" : "left";
    const y = box.top >= anchor.top ? "top" : "bottom";
    list.style.transformOrigin = `${y} ${x}`;
    list.animate(reduced()
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ opacity: 0, scale: ".97", translate: `0 ${y === "top" ? -4 : 4}px` }, { opacity: 1, scale: "1", translate: "0 0" }],
    { duration: POP_MS, easing: EASE_OUT });
  }

  // Toast: enters when shown, settles again when its text changes, fades when hidden.

  // A vertical offset added to whatever `translate` the element already has.
  function lifted(el, dy) {
    const base = getComputedStyle(el).translate;
    const [x = "0px", y = "0px"] = base === "none" ? [] : base.split(" ");
    return [`${x} calc(${y} + ${dy}px)`, `${x} ${y}`];
  }

  const toastEl = document.getElementById("toast");
  if (toastEl) {
    let shown = !toastEl.hidden;
    new MutationObserver(() => {
      const now = !toastEl.hidden;
      if (now) enterToast(shown);
      else if (shown) leaveToast();
      shown = now;
    }).observe(toastEl, { attributes: true, attributeFilter: ["hidden", "class"], childList: true });
  }

  function enterToast(again) {
    for (const animation of toastEl.getAnimations()) animation.cancel();
    if (reduced()) { toastEl.animate([{ opacity: again ? 0.4 : 0 }, { opacity: 1 }], { duration: POP_MS }); return; }
    const [from, to] = lifted(toastEl, again ? 0 : 8);
    toastEl.animate([
      { opacity: again ? 0.5 : 0, scale: again ? ".985" : ".97", translate: from },
      { opacity: 1, scale: "1", translate: to },
    ], { duration: POP_MS, easing: EASE_OUT });
  }

  function leaveToast() {
    const ghost = toastEl.cloneNode(true);
    ghost.removeAttribute("id");
    ghost.removeAttribute("role");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    ghost.hidden = false;
    ghost.classList.add("motion-ghost");
    document.body.append(ghost);
    const [at, to] = lifted(ghost, 0);
    const fade = ghost.animate(reduced()
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [{ opacity: 1, translate: at }, { opacity: 0, translate: to.replace(/\S+$/, (y) => `calc(${y} + 6px)`) }],
    { duration: EXIT_MS, easing: EASE_OUT, fill: "forwards" });
    fade.finished.catch(() => {}).then(() => ghost.remove());
  }

  // Steps and rows (FLIP): before a redraw, note where each keyed element is;
  // after it, start each one where it was and let it slide to where it is now.
  // New ones fade in a few px; removed ones fade out where they were.

  const KEYED = "[data-step], [data-item], [data-session]";
  const LOOSE = ["id", "data-step", "data-item", "data-session", "data-key", "data-tip", "data-time"];
  let painted = false;
  let wasHidden = document.hidden;
  let keyAt = -Infinity;

  document.addEventListener("keydown", () => { keyAt = performance.now(); }, true);
  document.addEventListener("pointerdown", () => { keyAt = -Infinity; }, true);
  document.addEventListener("visibilitychange", () => { if (document.hidden) wasHidden = true; });

  // One key per element: the section it is in, what it is (a card or a row) and its id.
  function keyOf(el) {
    const section = el.closest("section");
    const id = el.dataset.step !== undefined ? `step ${el.dataset.step}`
      : el.dataset.item !== undefined ? `item ${el.dataset.item}`
      : `session ${el.dataset.session}`;
    return `${section ? section.id : ""} ${el.tagName}.${el.classList[0] || ""} ${id}`;
  }

  function snapshot() {
    const found = new Map();
    const twice = new Set();
    for (const el of document.querySelectorAll(KEYED)) {
      // One inside another moves with it.
      if (el.parentElement.closest(KEYED)) continue;
      const key = keyOf(el);
      if (found.has(key)) { twice.add(key); continue; }
      const rect = el.getBoundingClientRect();
      // Inside a closed <details>: not on screen.
      if (!rect.width && !rect.height) continue;
      found.set(key, { el, rect, parent: el.parentElement, section: el.closest("section") });
    }
    for (const key of twice) found.delete(key);
    return found;
  }

  function nearScreen(rect) {
    const height = window.innerHeight;
    return rect.bottom > -height / 2 && rect.top < height * 1.5;
  }

  function strip(node) {
    for (const el of [node, ...node.querySelectorAll("*")]) {
      for (const name of LOOSE) el.removeAttribute(name);
    }
  }

  // The removed element's copy fades out where it was, over what slides into its place.
  // Inside its old container when that is still on the page, else in a bare copy of that
  // container (so styles that depend on it still apply) inside the section.
  function leave(entry) {
    const { el, rect, parent, section } = entry;
    const copy = el.cloneNode(true);
    strip(copy);
    copy.style.margin = "0";
    let box = copy;
    let host = parent && parent.isConnected ? parent : null;
    if (!host) {
      if (parent) {
        box = parent.cloneNode(false);
        strip(box);
        box.style.padding = "0";
        box.style.border = "0";
        box.append(copy);
      }
      host = section && section.isConnected && section.children.length ? section : document.body;
    }
    box.classList.add("motion-ghost");
    box.setAttribute("aria-hidden", "true");
    box.inert = true;
    Object.assign(box.style, {
      position: "absolute", left: "0px", top: "0px", margin: "0", zIndex: "1",
      width: `${rect.width}px`, height: `${rect.height}px`,
    });
    host.append(box);
    const at = box.getBoundingClientRect();
    box.style.left = `${rect.left - at.left}px`;
    box.style.top = `${rect.top - at.top}px`;
    const fade = box.animate(reduced()
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [{ opacity: 1 }, { opacity: 0, translate: "0 -4px", scale: ".98" }],
    { duration: EXIT_MS, easing: EASE_OUT, fill: "forwards" });
    fade.finished.catch(() => {}).then(() => box.remove());
  }

  function enter(el, afterMoves) {
    el.animate(reduced()
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ opacity: 0, translate: "0 6px" }, { opacity: 1, translate: "0 0" }],
    { duration: MOVE_MS, easing: EASE_OUT, delay: afterMoves ? 60 : 0, fill: "backwards" });
  }

  // A row that opened grows to its height; the rows below follow.
  function expand(row) {
    const body = row.querySelector(":scope > .row-body");
    if (!body) return;
    if (reduced()) { body.animate([{ opacity: 0 }, { opacity: 1 }], { duration: POP_MS }); return; }
    const style = getComputedStyle(body);
    const height = body.getBoundingClientRect().height;
    body.style.overflow = "hidden";
    const grow = body.animate([
      { height: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0 },
      { opacity: 1, offset: 0.6 },
      { height: `${height}px`, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, opacity: 1 },
    ], { duration: MOVE_MS, easing: EASE_OUT });
    grow.finished.catch(() => {}).then(() => { body.style.overflow = ""; });
  }

  function play(before, after) {
    const kept = [...after.keys()].filter((key) => before.has(key));
    const keptBefore = [...before.keys()].filter((key) => after.has(key));
    const added = [...after.keys()].filter((key) => !before.has(key));
    const removed = [...before.keys()].filter((key) => !after.has(key));
    const reordered = kept.some((key, index) => key !== keptBefore[index]);
    // Without added, removed or reordered elements only sizes changed: an element
    // pushed down by one that grew stays put, one that moved up slides into the room.
    const structural = added.length > 0 || removed.length > 0 || reordered;
    const moves = [];
    for (const key of kept) {
      const was = before.get(key);
      const now = after.get(key);
      if (now.el !== was.el && now.el.classList.contains("open") && !was.el.classList.contains("open")) expand(now.el);
      const dx = was.rect.left - now.rect.left;
      const dy = was.rect.top - now.rect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      if (!structural && dy < 1) continue;
      if (!nearScreen(was.rect) && !nearScreen(now.rect)) continue;
      moves.push([now.el, structural ? dx : 0, dy]);
    }
    if (moves.length > MOVE_LIMIT) return;
    if (!reduced()) {
      for (const [el, dx, dy] of moves) {
        el.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], { duration: MOVE_MS, easing: EASE_OUT });
      }
    }
    for (const key of removed) if (nearScreen(before.get(key).rect)) leave(before.get(key));
    const afterMoves = moves.length > 0 || removed.length > 0;
    for (const key of added) if (nearScreen(after.get(key).rect)) enter(after.get(key).el, afterMoves);
  }

  // Runs `draw` (which redraws the board's sections) and animates what moved. It
  // shows the redraw at once on the first paint, on the first one after the tab
  // was hidden, and right after a key press, so keyboard actions stay instant.
  function redraw(draw) {
    const still = !painted || wasHidden || document.hidden || performance.now() - keyAt < KEY_QUIET_MS;
    painted = true;
    if (!document.hidden) wasHidden = false;
    if (still) { draw(); return; }
    // Measured mid-flight, an element that is still sliding starts its next slide from where it is seen.
    const before = snapshot();
    draw();
    try {
      play(before, snapshot());
    } catch (error) {
      console.error("Motion: the redraw animation failed", error);
    }
  }

  window.Motion = Object.freeze({ redraw });
})();
