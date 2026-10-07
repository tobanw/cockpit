"use strict";

// The log (VIEW-4): what agents and Cockpit closed in the last 48 hours that Fela has not seen yet.
// A readout in the header shows how many and opens the list, newest first: a step's ask or an item's
// title, the closer's note, what happened, who closed it and how long ago, each with Got it. All seen
// clears the list up to the poll it was drawn from, so an entry that came in meanwhile stays. The
// readout is gone while nothing is unseen, and while the server sends no log.
//
// It loads after app.js and uses its helpers: it reads the drawn state after each redraw (`ui`,
// `drawn`) and marks entries seen through `run`, `optimistic` and `api` like the page's other
// controls, so a press shows at once and a refusal puts the entries back (UI-8).

(() => {
  const ACTIONS = { done: "Done", dismissed: "Dismissed", archived: "Archived", "stage done": "Stage done" };
  // Done and stage done are work finished (green); dismissed and archived are set aside (grey).
  const FINISHED = new Set(["done", "stage done"]);
  const box = document.getElementById("log");
  if (!box) return;

  const menu = h("details", { class: "menu log-menu" });
  const count = h("b", { class: "log-count" });
  const summary = h("summary", { class: "log-key" }, icon("log"), count);
  const heading = h("span", { class: "log-heading" });
  const allSeen = h("button", { class: "log-all", type: "button", title: "Mark every entry in this list seen" },
    icon("check"), h("span", { class: "label", text: "All seen" }));
  const entries = h("div", { class: "log-entries" });
  const panel = h("div", { class: "log-list", role: "region", "aria-label": "Closed by agents and Cockpit, not seen yet" },
    h("div", { class: "log-head" }, heading, allSeen), entries);
  menu.append(summary, panel);
  box.replaceChildren(menu);

  let drawnPrint = "";
  let drawnNow = null;

  // Who closed it: the sweeper, a session by its name, or Cockpit.
  function closer(actor, sessions) {
    if (actor === "cockpit") return "Cockpit";
    const name = (actor || "").replace(/^agent:/, "");
    if (name === "sweep") return "the sweeper";
    const short = /^claude-([0-9a-f]{8})$/.exec(name);
    if (short) {
      const session = sessions.find((one) => one.session_id.startsWith(short[1]));
      return session && session.name ? session.name : "a session";
    }
    return name;
  }

  function unseen(state) {
    const log = state.closed_recently && state.closed_recently.log;
    return log ? log.filter((entry) => entry.seen_at === null) : null;
  }

  function same(entry, kind, id) {
    return entry.kind === kind && entry.id === id;
  }

  // Marks entries seen in the state the page draws: each named (kind, id), or all up to `through`.
  function markSeen(state, test) {
    const at = new Date().toISOString();
    let marked = 0;
    const log = state.closed_recently.log.map((entry) => {
      if (entry.seen_at !== null || !test(entry)) return entry;
      marked++;
      return { ...entry, seen_at: at };
    });
    return {
      ...state,
      closed_recently: { ...state.closed_recently, log },
      counts: { ...state.counts, unseen_closures: Math.max(0, state.counts.unseen_closures - marked) },
    };
  }

  function seen(body, test) {
    return run(`closures:${JSON.stringify(body)}`, async () => {
      try {
        await optimistic((shown) => markSeen(shown, test), () => api("POST", "/api/closures/seen", body), null);
      } catch (error) {
        throw refused("Not marked seen", error);
      }
    }, null);
  }

  function gotIt(entry) {
    seen({ ids: [[entry.kind, entry.id]] }, (other) => same(other, entry.kind, entry.id));
  }

  allSeen.addEventListener("click", () => {
    const through = drawnNow;
    if (!through) return;
    seen({ through }, (entry) => entry.closed_at <= through);
  });

  // app.js closes an open menu on a click outside it; a press here redraws the list, which takes the
  // pressed key out of the page before that check, so the click stops at the panel.
  panel.addEventListener("click", (event) => event.stopPropagation());
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    event.stopPropagation();
    menu.open = false;
    summary.focus();
  });
  // Emptied by All seen while open, the readout stays until the list closes.
  menu.addEventListener("toggle", draw);

  function entryRow(entry, sessions) {
    const title = entry.kind === "step" ? (entry.ask_html ? plainText(entry.ask_html) : entry.ask) : entry.item_title;
    const by = closer(entry.closed_by, sessions);
    const kindWords = entry.kind === "step" ? "Step" : "Item";
    const finished = FINISHED.has(entry.action);
    return h("div", { class: `log-entry${finished ? " finished" : ""}` },
      h("span", { class: "log-kind", role: "img", "aria-label": kindWords, title: kindWords }, icon(entry.kind === "step" ? "step" : "doc")),
      h("div", { class: "log-words" },
        h("p", { class: "log-title", title: entry.kind === "step" ? `${title}\nItem: ${entry.item_title}` : title, text: title }),
        entry.note && h("p", { class: "log-note", title: entry.note, text: entry.note }),
        // What happened and how long ago stay whole; a long closer name gives way.
        h("p", { class: "log-what", "data-time": entry.closed_at, title: `${ACTIONS[entry.action] || entry.action} by ${by}` },
          h("span", { text: ACTIONS[entry.action] || entry.action }), h("span", { class: "log-by", text: by }),
          h("span", { text: age(entry.closed_at) }))),
      h("button", {
        class: "log-got", type: "button", title: "Take it off the list", "aria-label": `Got it: ${title}`,
        "data-entry": `${entry.kind}:${entry.id}`, onclick: () => gotIt(entry),
      }, icon("check"), h("span", { class: "label", text: "Got it" })));
  }

  function draw() {
    const state = typeof ui === "object" && ui.state ? drawn(ui.state) : null;
    const list = state && unseen(state);
    const total = list ? list.length : 0;
    box.hidden = !list || (total === 0 && !menu.open);
    if (!list) return;
    // The ages are in the print, so they stay current while the list is the same.
    const print = JSON.stringify([list, list.map((entry) => age(entry.closed_at)), state.counts.unseen_closures]);
    if (print === drawnPrint) return;
    drawnPrint = print;
    drawnNow = state.now;
    const words = total === 1 ? "1 closed entry you have not seen" : `${total} closed entries you have not seen`;
    count.textContent = String(total);
    summary.classList.toggle("none", total === 0);
    summary.setAttribute("aria-label", `Log: ${words}`);
    summary.title = `Log · ${total} new\nClosed by agents and Cockpit in the last 48 hours, not seen yet`;
    // A redraw keeps the focus on the same entry's key, or, when that entry left, on the one now in its
    // place; with the list emptied it goes back to the readout.
    const keys = [...entries.querySelectorAll(".log-got")];
    const at = keys.indexOf(document.activeElement);
    const held = at >= 0 ? keys[at].dataset.entry : null;
    const lost = at >= 0 || (document.activeElement === allSeen && total === 0);
    heading.textContent = total ? `Log · ${total} new` : "Log · all seen";
    allSeen.hidden = total === 0;
    entries.replaceChildren(...(total
      ? list.map((entry) => entryRow(entry, state.sessions))
      : [h("p", { class: "log-empty", text: "Nothing new. What agents close shows here." })]));
    if (lost) {
      const now = [...entries.querySelectorAll(".log-got")];
      (now.find((key) => key.dataset.entry === held) || now[Math.min(Math.max(at, 0), now.length - 1)] || summary).focus();
    }
  }

  // app.js redraws the header's counts on every redraw; the log follows.
  const counts = document.getElementById("counts");
  if (counts) new MutationObserver(draw).observe(counts, { childList: true });
  draw();
})();
