"use strict";

// The board page's two views (VIEW-3) and the status lights (VIEW-2) at the top of both.
//
// Cockpit holds what Fela acts on: Blocked and waiting, Next up, the queue, Goals and Feedback. Board
// holds the rest: All work, Sessions, Messages, Patterns, Your time and Permissions. The status lights
// head both views.
// The URL's #board picks Board, so a reload keeps the view and a link can point to it; the tabs switch
// without a reload. Both views stay in the page, the other one hidden, so app.js keeps every section
// up to date. This script loads in <head> without defer, so the view is set before the first paint.
//
// The status lights: one light per open item, grouped by who has the next move, in that group's
// colour; an item whose agent is idle or stopped, or that no one holds, is dim, and so is an item of
// Fela's whose step waits for a place in the queue: the lit pilot lamps are the items the header's
// amber count stands for. The pointer on a group
// (a tap on a phone) lists its items; a click on one opens it in Board's All work. The lights change
// only when the state does: nothing moves on its own (UI-16, UI-23).
//
// It reads app.js's state (`ui`, `BALLS`, `sessionState`) after each redraw, and routes app.js's
// "scroll to" for a section on the other view through the view switch.

(() => {
  const root = document.documentElement;
  const BOARD = new Set(["work", "sessions", "messages", "patterns", "time", "permissions"]);
  // Fela's single-key shortcuts act on Next up, which Board hides.
  const NEXT_KEYS = new Set(["r", "e", "x", "z"]);

  const viewOf = () => (location.hash === "#board" ? "board" : "cockpit");
  root.dataset.view = viewOf();

  function markTabs() {
    for (const tab of document.querySelectorAll(".page-tabs a[data-view]")) {
      if (tab.dataset.view === root.dataset.view) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
  }

  function showView(view, push) {
    if (push) history.pushState(null, "", view === "board" ? "#board" : `${location.pathname}${location.search}`);
    const changed = root.dataset.view !== view;
    root.dataset.view = view;
    markTabs();
    if (changed) window.scrollTo(0, 0);
  }

  // The status lights.

  const LIT = { you: true, bots: true, people: true, shipping: true, agents: false, planning: false, nobody: false };
  let drawnPrint = "";

  // Whether one of the item's sessions works now.
  function busy(item, sessions) {
    return item.sessions.some((id) => {
      const session = sessions.get(id);
      return Boolean(session) && sessionState(session) === "working";
    });
  }

  // What a dim lamp means in a group: Fela's step not yet in the queue, or an agent not working.
  const dimWords = (ball) => (ball === "you" ? "ready next" : "idle");

  // The plate's detail line: how many of Fela's items have a step in the queue, how many of the
  // agents' items have their agent working and how many are idle (both always), or that no one holds
  // the items; the other groups need none.
  function groupDetail(group) {
    const dim = group.items.filter((item) => !item.lit).length;
    const lit = group.items.length - dim;
    if (group.ball === "nobody") return "No one holds these";
    if (group.ball === "agents") return `${lit} working · ${dim} idle`;
    if (dim === 0) return "";
    return lit ? `${lit} in your queue · ${dim} ${dimWords(group.ball)}` : `${dim} ${dimWords(group.ball)}`;
  }

  // The plate's readout: the agents' group counts only the items whose agent works now, the others
  // every item.
  function groupCount(group) {
    return group.ball === "agents" ? group.items.filter((item) => item.lit).length : group.items.length;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function drawLights() {
    const box = document.getElementById("overview");
    const state = typeof ui === "object" && ui.state;
    if (!box || !state) return;
    const sessions = new Map(state.sessions.map((session) => [session.session_id, session]));
    const queued = new Set(state.queue.map((step) => step.item_id));
    const working = state.sessions.filter((session) => sessionState(session) === "working").length;
    if (working > 0) root.dataset.working = String(Math.min(working, 5));
    else delete root.dataset.working;
    const groups = BALLS.filter(([ball]) => ball !== "done").map(([ball, label]) => ({
      ball,
      label,
      items: state.items.filter((item) => item.ball === ball).map((item) => ({
        id: item.id,
        title: item.title,
        lit: ball === "you" ? queued.has(item.id) : LIT[ball] || (ball !== "nobody" && busy(item, sessions)),
        age: item.updated_at ? age(item.updated_at) : "",
        at: item.updated_at,
      // Lit lamps first, so a group's lit count reads at a glance; each part keeps the newest first.
      })).sort((one, other) => other.lit - one.lit),
    })).filter((group) => group.items.length > 0);
    const print = JSON.stringify(groups);
    if (print === drawnPrint && box.firstChild) return;
    drawnPrint = print;
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    const panel = el("div", "lights");
    for (const group of groups) {
      const dim = group.items.filter((item) => !item.lit).length;
      const words = group.ball === "agents"
        ? `${group.label}: ${group.items.length - dim} working, ${dim} idle`
        : `${group.label}: ${group.items.length}${dim && group.ball !== "nobody" ? `, ${dim} ${dimWords(group.ball)}` : ""}`;
      const cell = el("div", `light-group ${group.ball}`);
      cell.tabIndex = 0;
      cell.setAttribute("role", "group");
      cell.setAttribute("aria-label", words);
      const lamps = el("span", "lamps");
      lamps.setAttribute("aria-hidden", "true");
      for (const item of group.items) lamps.append(el("span", `lamp${item.lit ? "" : " dim"}`));
      // The plate is a hover card (UI-27): the group's character, name and count as its header, a
      // short detail under it where one helps, then each item's title and how long since it changed.
      const list = el("div", "light-list");
      const head = el("div", "light-head");
      const naming = el("span", "light-naming");
      naming.append(el("span", "light-name", group.label));
      const detail = groupDetail(group);
      if (detail) naming.append(el("span", "light-detail", detail));
      head.append(el("span", "light-head-mark"), naming, el("b", "light-count", String(groupCount(group))));
      list.append(head);
      for (const item of group.items) {
        const entry = el("button", `light-item${item.lit ? "" : " dim"}`);
        entry.type = "button";
        entry.setAttribute("aria-label", `${item.title}: open it in Board's All work`);
        const when = el("span", "light-age", item.age);
        if (item.at) when.dataset.time = item.at;
        entry.append(el("span", "lamp"), el("span", "light-title", item.title), when);
        entry.addEventListener("click", () => openOnBoard(item.id, group.ball));
        list.append(entry);
      }
      cell.append(el("span", "light-mark"), lamps, list);
      panel.append(cell);
    }
    const sum = el("span", "lights-sum", total ? `${total} open` : "Nothing open");
    sum.title = `${total} open items\nOne light each, by who has the next move\nDim: its agent is idle or stopped, no one has it, or your step waits for a place in the queue`;
    panel.append(sum);
    // A redraw keeps the focus where it was: on a group, or on an item in its plate.
    const focused = box.contains(document.activeElement) ? document.activeElement : null;
    const groupAt = focused ? [...box.querySelectorAll(".light-group")].indexOf(focused.closest(".light-group")) : -1;
    const ballAt = groupAt >= 0 ? box.querySelectorAll(".light-group")[groupAt].classList[1] : null;
    const itemAt = focused && focused.matches(".light-item") ? [...focused.parentElement.querySelectorAll(".light-item")].indexOf(focused) : -1;
    box.replaceChildren(panel);
    placeLists();
    if (ballAt) {
      const cell = panel.querySelector(`.light-group.${ballAt}`);
      const items = cell ? cell.querySelectorAll(".light-item") : [];
      const target = itemAt >= 0 && items.length ? items[Math.min(itemAt, items.length - 1)] : cell;
      if (target) target.focus();
    }
  }

  // Each group's plate drops from the group's left edge, moved left as far as it needs to end inside
  // the strip, so no plate reaches past the screen's edge, shown or hidden.
  function placeLists() {
    const strip = document.querySelector("#overview .lights");
    if (!strip) return;
    const bounds = strip.getBoundingClientRect();
    for (const list of strip.querySelectorAll(".light-list")) {
      list.style.removeProperty("left");
      const left = list.parentElement.getBoundingClientRect().left;
      const over = left + list.offsetWidth - bounds.right;
      if (over > 0) list.style.left = `${-Math.round(Math.min(over, left - bounds.left))}px`;
    }
  }

  // Opens an item's row in Board's All work: its group opens, then its row, which comes to the
  // middle of the screen.
  async function openOnBoard(itemId, ball) {
    showView("board", true);
    const group = document.querySelector(`#work details.group.${ball}`);
    if (group && !group.open) {
      group.open = true;
      // app.js records the open group on its toggle event, which fires after this task.
      await new Promise((resolve) => setTimeout(resolve));
    }
    const row = document.querySelector(`#work .row[data-item="${itemId}"]`);
    if (row && !row.classList.contains("open")) row.querySelector(".row-head").click();
    const shown = document.querySelector(`#work .row[data-item="${itemId}"]`);
    if (shown) shown.scrollIntoView({ block: "center" });
  }

  function start() {
    markTabs();
    for (const tab of document.querySelectorAll(".page-tabs a[data-view]")) {
      tab.addEventListener("click", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (tab.dataset.view !== root.dataset.view) showView(tab.dataset.view, true);
      });
    }
    window.addEventListener("popstate", () => showView(viewOf(), false));
    window.addEventListener("hashchange", () => showView(viewOf(), false));

    // On Board, Next up's keys rest: Next up is on the other view.
    window.addEventListener("keydown", (event) => {
      if (root.dataset.view !== "board" || !NEXT_KEYS.has(event.key)) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.target.closest && event.target.closest("input, textarea, select, [contenteditable]")) return;
      event.stopPropagation();
      if (typeof toast === "function") toast("R, E, X and Z act on Next up: switch to Cockpit for them", false);
    }, true);

    // app.js scrolls to a section from the header's counts; one on the other view switches to it first.
    if (typeof scrollToId === "function") {
      const scrollTo = scrollToId;
      window.scrollToId = (id) => {
        const view = BOARD.has(id) ? "board" : "cockpit";
        if (view !== root.dataset.view) showView(view, true);
        scrollTo(id);
      };
    }
    if (typeof openFailures === "function") {
      const failures = openFailures;
      window.openFailures = () => {
        if (root.dataset.view !== "board") showView("board", true);
        failures();
      };
    }

    // app.js redraws the header's counts on every redraw; the lights follow.
    const counts = document.getElementById("counts");
    if (counts && document.getElementById("overview")) {
      new MutationObserver(drawLights).observe(counts, { childList: true });
      drawLights();
      window.addEventListener("resize", placeLists);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
