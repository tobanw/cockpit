"use strict";

// The log (VIEW-4): what agents and Cockpit took off Fela's view in the last 48 hours that Fela has not
// seen yet. An agent archives at most, so the page calls every entry archived, whatever the server's
// action. A readout in the header shows how many (99+ past that) and opens the list, newest first, two
// lines an entry: a step's ask or an item's title, then who archived it (left out for a session with no
// name), their note (or how it ended when there is none) and how long ago; the whole note is in the
// line's tooltip. Each has a Got it key. Opening the list marks nothing seen. All seen clears the list up to the poll it
// was drawn from, so an entry that came in meanwhile stays. The readout is gone while nothing is
// unseen, and while the server sends no log.
//
// It loads after app.js and uses its helpers: it reads the drawn state after each redraw (`ui`,
// `drawn`) and marks entries seen through `run`, `optimistic` and `api` like the page's other
// controls, so a press shows at once and a refusal puts the entries back (UI-8).

(() => {
  // How an entry ended, when that says more than "archived".
  const ACTIONS = { done: "Done", dismissed: "Dismissed", archived: null, "stage done": "Stage done" };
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
  const panel = h("div", { class: "log-list", role: "region", "aria-label": "Archived by agents and Cockpit, not seen yet" },
    h("div", { class: "log-head" }, heading, allSeen), entries);
  menu.append(summary, panel);
  box.replaceChildren(menu);
  // The list keeps its open state like every menu (`rememberOpen`), so Reload brings it back open.
  menu.open = ui.open.has("menu:log");
  rememberOpen(menu, (open) => { if (open) ui.open.add("menu:log"); else ui.open.delete("menu:log"); });

  let drawnPrint = "";
  let drawnNow = null;

  // Who archived it: the sweeper, a session by its name, an agent by the name it gave with --as, or
  // Cockpit; null for a session with no name, which the line leaves out.
  function closer(actor, sessions) {
    if (actor === "cockpit") return "Cockpit";
    const name = (actor || "").replace(/^agent:/, "");
    if (name === "sweep") return "The sweeper";
    const short = /^claude-([0-9a-f]{8})$/.exec(name);
    if (short) {
      const session = sessions.find((one) => one.session_id.startsWith(short[1]));
      return session && session.name ? session.name : null;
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
    const who = closer(entry.closed_by, sessions);
    const how = entry.action in ACTIONS ? ACTIONS[entry.action] : entry.action;
    const by = who ? `${how || "Archived"} by ${who}` : how || "Archived";
    const kindWords = entry.kind === "step" ? "Step" : "Item";
    const finished = FINISHED.has(entry.action);
    return h("div", { class: `log-entry${finished ? " finished" : ""}` },
      h("span", { class: "log-kind", role: "img", "aria-label": kindWords, title: kindWords }, icon(entry.kind === "step" ? "step" : "doc")),
      h("div", { class: "log-words" },
        h("p", { class: "log-title", title: entry.kind === "step" ? `${title}\nItem: ${entry.item_title}` : title, text: title }),
        h("p", { class: "log-note", "data-time": entry.closed_at, title: entry.note ? `${by}\n${entry.note}` : by },
          h("span", { class: "log-what", text: who ? `${who} · ${entry.note || (how || "archived").toLowerCase()}` : entry.note || how || "Archived" }),
          h("span", { class: "log-age", text: age(entry.closed_at) }))),
      h("button", {
        class: "log-got", type: "button", title: "Got it\nTakes it off the archived list", "aria-label": `Got it: ${title} (${by})`,
        "data-entry": `${entry.kind}:${entry.id}`, onclick: () => gotIt(entry),
      }, icon("check")));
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
    const words = total === 1 ? "1 archived entry you have not seen" : `${total} archived entries you have not seen`;
    count.textContent = total > 99 ? "99+" : String(total);
    summary.classList.toggle("none", total === 0);
    summary.setAttribute("aria-label", `Archived by agents: ${words}`);
    summary.title = `Archived by agents · ${total} new\nWhat agents and Cockpit archived in the last 48 hours, not seen yet`;
    // A redraw keeps the focus on the same entry's key, or, when that entry left, on the one now in its
    // place; with the list emptied it goes back to the readout.
    const keys = [...entries.querySelectorAll(".log-got")];
    const at = keys.indexOf(document.activeElement);
    const held = at >= 0 ? keys[at].dataset.entry : null;
    const lost = at >= 0 || (document.activeElement === allSeen && total === 0);
    // A phone leaves out "by agents", so the placard and All seen fit its title bar.
    heading.replaceChildren("Archived", h("span", { class: "log-heading-by", text: " by agents" }), total ? ` · ${total} new` : " · all seen");
    allSeen.hidden = total === 0;
    entries.replaceChildren(...(total
      ? list.map((entry) => entryRow(entry, state.sessions))
      : [h("p", { class: "log-empty", text: "Nothing new. What agents archive shows here." })]));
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
