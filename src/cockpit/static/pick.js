"use strict";

// The parts feedback mode offers (SPEC FEEDBACK-7), shared by the Cockpit page (app.js) and the other tabs
// (feedback.js). The user sees boxes, not the page's structure, so every guess and every step is a part whose
// box looks different from the one before: an element and its wrapper that cover the same box count as one.
// Each page passes its own `pickable` selector (what a pick may land on) and `controls` (the picker's own keys
// and boxes, which are never picked).
const Pick = (() => {
  // Two boxes the eye cannot tell apart: every edge within 3 px.
  function sameBox(a, b) {
    const r = a.getBoundingClientRect();
    const s = b.getBoundingClientRect();
    return Math.abs(r.left - s.left) <= 3 && Math.abs(r.top - s.top) <= 3
      && Math.abs(r.right - s.right) <= 3 && Math.abs(r.bottom - s.bottom) <= 3;
  }

  // The part around `el` with a box of its own; the whole page past the last one.
  function around(el, pickable) {
    let part = el;
    do part = (part.parentElement && part.parentElement.closest(pickable)) || document.body;
    while (part !== document.body && sameBox(part, el));
    return part;
  }

  // The part at a point: the smallest pickable part under it, an input box included.
  function at(x, y, pickable, controls) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.closest(controls)) return null;
      const part = el.closest(pickable);
      if (part) return part;
    }
    return null;
  }

  // The guesses one spot offers, each click there the next: the part under the pointer, then the parts
  // around it up to its named area (a section, a card), then its neighbours: the parts just before and
  // after it, from the nearest level of the page that has any.
  function guesses(first, pickable) {
    const list = [first];
    const add = (part) => { if (part && part !== document.body && !list.some((seen) => seen === part || sameBox(seen, part))) list.push(part); };
    for (let part = first; part !== document.body && !part.id;) {
      part = around(part, pickable);
      add(part);
    }
    for (let el = first; el && el !== document.body; el = el.parentElement) {
      const before = neighbour(el, "previousElementSibling", pickable);
      const after = neighbour(el, "nextElementSibling", pickable);
      if (!before && !after) continue;
      add(before);
      add(after);
      break;
    }
    return list;
  }

  // The nearest sibling on one side that is or holds a part with a box to see.
  function neighbour(el, side, pickable) {
    for (let next = el[side]; next; next = next[side]) {
      const part = next.matches(pickable) ? next : next.querySelector(pickable);
      if (part && part.getClientRects().length) return part;
    }
    return null;
  }

  // Narrower: the part inside `el` on the way back to `from`, the part the user clicked; null where the way ends.
  function toward(el, from, pickable) {
    if (el === from || !el.contains(from)) return null;
    let part = from;
    while (around(part, pickable) !== el) part = around(part, pickable);
    return part;
  }

  // What the part says: its words, else an input's value or placeholder, else its label.
  function words(el) {
    const text = el.matches("input, textarea, select") ? (el.value || el.placeholder || "") : el.innerText;
    return text || el.getAttribute("aria-label") || el.title || el.dataset.tip || "";
  }

  // A copy of the part to show in the feedback box: its look frozen into inline styles, scaled down to fit
  // `width` by `height`. Null where it would shrink past half its size (a whole section, the page), so the
  // box shows the part's words instead. The copy is inert: no ids, keys or names of its own.
  const SKIP = /^(transition|animation|anchor-name|position-anchor|view-transition|cursor|pointer-events)/;
  function copy(el, width, height) {
    if (el === document.body) return null;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const scale = Math.min(1, width / box.width, height / box.height);
    if (scale < 0.5) return null;
    const clone = el.cloneNode(true);
    const originals = [el, ...el.querySelectorAll("*")];
    const clones = [clone, ...clone.querySelectorAll("*")];
    if (originals.length > 600) return null;
    originals.forEach((original, i) => {
      const style = getComputedStyle(original);
      const target = clones[i];
      for (const name of style) if (!SKIP.test(name)) target.style.setProperty(name, style.getPropertyValue(name));
      for (const name of ["id", "data-key", "name", "for", "tabindex", "autofocus"]) target.removeAttribute(name);
      if (target.classList) target.classList.remove("pick-hover", "pick-chosen");
      if ("value" in original && typeof original.value === "string") target.value = original.value;
    });
    clone.style.setProperty("position", "static");
    clone.style.setProperty("margin", "0");
    clone.style.setProperty("outline", "none");
    // The part keeps its own size: limits in percent would resolve against the copy's small frame.
    clone.style.setProperty("width", `${box.width}px`);
    clone.style.setProperty("height", `${box.height}px`);
    for (const name of ["min-width", "min-height"]) clone.style.setProperty(name, "0");
    for (const name of ["max-width", "max-height"]) clone.style.setProperty(name, "none");
    clone.style.setProperty("transform", `scale(${scale})`);
    clone.style.setProperty("transform-origin", "0 0");
    const frame = document.createElement("div");
    frame.className = "pick-copy";
    frame.inert = true;
    frame.setAttribute("aria-hidden", "true");
    frame.style.width = `${Math.ceil(box.width * scale)}px`;
    frame.style.height = `${Math.ceil(box.height * scale)}px`;
    frame.append(clone);
    return frame;
  }

  // The colour the part stands on: the nearest opaque background at or behind it. A tint (a well's
  // translucent wash) is passed over for the colour under it, which sets how the part reads.
  function ground(el) {
    for (let part = el; part; part = part.parentElement) {
      const colour = getComputedStyle(part).backgroundColor;
      const alpha = colour.match(/(?:,|\/)\s*([\d.]+)(%?)\)$/);
      if (!alpha || Number(alpha[1]) >= (alpha[2] ? 100 : 1)) return colour;
    }
    return "var(--bg)";
  }

  return { around, at, guesses, toward, words, copy, ground };
})();
