"use strict";

// Overview options (/preview/overview): the choices Fela makes before the overview changes. The first
// is how a status-light plate says more about each entry (SPEC VIEW-5), the second how a view on Board
// shows where each piece of work stands (SPEC VIEW-6), the third how a change on the overview explains
// itself (SPEC VIEW-7). All draw the live board from GET /api/state once, on load. The page writes
// nothing to the server; the URL's query keeps the options shown (?entries=A&stages=2&changes=X), so a
// link can point at one.

(() => {
  const STAGE_WORDS = {
    planning: "planning", building: "building", review: "in review",
    dev: "on dev", staging: "on staging", prod: "in prod", done: "done",
  };
  const BALLS = [
    ["you", "Waiting on you"],
    ["agents", "With agents"],
    ["bots", "With review bots"],
    ["people", "With other people"],
    ["shipping", "Shipping"],
    ["nobody", "No one has the next move"],
    ["planning", "Planning"],
  ];
  const BALL_NAME = new Map(BALLS);
  const LIT = { you: true, bots: true, people: true, shipping: true, agents: false, planning: false, nobody: false };
  const TICKET = /linear\.app\/[^/]+\/issue\/([A-Z]+-\d+)/;

  const ENTRY_OPTIONS = [
    {
      id: "today", name: "Today",
      for: ["The shortest plate: one line per entry."],
      against: ["Says nothing about who holds an entry or why it is in this group."],
    },
    {
      id: "A", name: "A · Who and stage", recommended: true,
      for: [
        "Every entry answers who holds it, whether it is a PR, and which one: \"Nameer · in review · algo#1671\".",
        "Same order and groups as today; the second line fits every group (your step's ask, an agent's state, a release).",
      ],
      against: [
        "The plate is about twice as tall: 15 entries reach about 650 px and scroll past 11.",
        "Says who, not why: the reason stays in the item's summary on Board.",
      ],
    },
    {
      id: "B", name: "B · Grouped by who",
      for: [
        "Shows at a glance how much each person or release holds: Nameer 4, the admin-portal prod release 3.",
        "One line per entry, so the plate stays short.",
      ],
      against: [
        "Entries leave their newest-first order, so a fresh change is harder to spot.",
        "Grouping adds little where one holder has everything: your queue, or one agent per item.",
      ],
    },
    {
      id: "C", name: "C · With the summary",
      for: ["Says why each entry waits, in the owning session's words, without opening anything."],
      against: [
        "The tallest plate, about three times today's; it scrolls after 5 or 6 entries.",
        "Summaries run to 300 characters and often end with the key fact, which the two-line cut hides.",
      ],
    },
  ];

  // Where work stands: Fela's own list (drafting ticket, drafting PR, getting PR ready, in dev, tested
  // dev, staging, prod) mapped onto what items store: the stage, and for a PR in review who holds it.
  const CATS = [
    { id: "planning", name: "Planning", short: "Plan", word: "planning", hint: "No code yet: a ticket, a plan or a question", from: "stage planning, or none", fela: "drafting ticket" },
    { id: "building", name: "Building", short: "Build", word: "building", hint: "Code in progress, no PR ready", from: "stage building", fela: "drafting PR" },
    { id: "ready", name: "Getting the PR ready", short: "Ready", word: "getting ready", hint: "An agent or a review bot works on the open PR", from: "stage review, held by an agent, a bot or no one", fela: "getting PR ready" },
    { id: "review", name: "In review", short: "Review", word: "in review", hint: "The PR waits on a person: you or a teammate", from: "stage review, held by you or a person", fela: "" },
    { id: "dev", name: "On dev", short: "Dev", word: "on dev", hint: "Merged and on dev", from: "stage dev", fela: "in dev" },
    { id: "staging", name: "On staging", short: "Stag.", word: "on staging", hint: "On staging, waits for the prod release", from: "stage staging", fela: "staging" },
    { id: "prod", name: "In prod", short: "Prod", word: "in prod", hint: "Shipped; a follow-up may remain", from: "stage prod", fela: "prod" },
    { id: "done", name: "Done", short: "Done", word: "done", hint: "Closed this week", from: "stage done", fela: "" },
  ];
  const CAT_AT = new Map(CATS.map((cat, at) => [cat.id, at]));

  const STAGE_OPTIONS = [
    {
      id: "1", name: "1 · Columns",
      for: [
        "The familiar board: one column per stage, so you see where work piles up.",
        "Each entry lists its PRs with their own stage, under the stage of the one furthest behind.",
      ],
      against: [
        "Seven columns need the full width; on a phone they scroll sideways.",
        "An entry stands in one column even when its PRs are at three stages.",
      ],
    },
    {
      id: "2", name: "2 · Ticket tracks", recommended: true,
      for: [
        "One row per piece of work, with a mark per PR at its own stage and who holds it there.",
        "Shows a ticket spread over stages: the attraction model ticket has PRs in review, on dev and on staging.",
      ],
      against: [
        "The densest of the three: a reader follows marks across the row.",
        "On a phone the track narrows to seven small cells with short stage names.",
      ],
    },
    {
      id: "3", name: "3 · Sections",
      for: [
        "Reads like All work: one section per stage, one below the other; fits a phone as is.",
        "The simplest to build and to keep in step with the rest of Board.",
      ],
      against: [
        "A list, with no picture of the flow from stage to stage.",
        "An entry stands under the stage of its PR furthest behind; the others show as tags.",
      ],
    },
  ];

  const CHANGE_OPTIONS = [
    {
      id: "X", name: "X · The count explains itself", recommended: true,
      for: [
        "Answers the thing you pointed at: \"49 open\" says +3 −2 and, when you point at it, which items came and went and why.",
        "Each light shows how many came in; its plate puts the reason under each changed entry. Nothing takes room until you look.",
      ],
      against: [
        "You point or tap to read it; the count only hints that something changed.",
        "On a busy stretch the card grows long: the last 3 hours here hold a dozen changes.",
      ],
    },
    {
      id: "Y", name: "Y · What changed list",
      for: [
        "Reads like a short story of the last hours: one plain sentence per change, with who did it and why.",
        "The same on a phone; nothing to point at.",
      ],
      against: [
        "Takes room on the page, and a busy day has well over a hundred changes, so it needs the time filter.",
        "Repeats what Board already shows for work you have seen.",
      ],
    },
    {
      id: "Z", name: "Z · Moving lights with captions",
      for: [
        "The lively reading: a light travels to its new group and a caption says who moved it and why.",
        "Changes that arrive while the page is open catch your eye without a notification.",
      ],
      against: [
        "Motion pulls the eye while you read a step; a replay of many changes takes a while (it plays the last 8).",
        "Only helps while you watch; a change from the night needs the replay.",
      ],
    },
  ];
  const WINDOWS = [["seen", "Since your last visit"], ["3", "Last 3 hours"], ["12", "Last 12 hours"], ["24", "Last 24 hours"]];
  // What this browser last saw: when, and which group held each open item. Only this page reads it.
  const SEEN_KEY = "cockpit-preview-overview-seen";

  const params = new URLSearchParams(location.search);
  const view = {
    entries: ENTRY_OPTIONS.some((option) => option.id === params.get("entries")) ? params.get("entries") : "A",
    stages: STAGE_OPTIONS.some((option) => option.id === params.get("stages")) ? params.get("stages") : "2",
    changes: CHANGE_OPTIONS.some((option) => option.id === params.get("changes")) ? params.get("changes") : "X",
    window: "3",
  };
  let board = null;
  let raw = null;
  let seen = null;

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (name === "class") node.className = value;
      else if (name === "text") node.textContent = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function age(iso) {
    if (!iso) return "";
    const minutes = Math.floor(Math.max(0, Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) return "now";
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 2880) return `${Math.floor(minutes / 60)}h`;
    return `${Math.floor(minutes / 1440)}d`;
  }

  const plain = (markdown) => (markdown || "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "");

  // The board as the options need it: each open item with who holds it, its stage, its main link, its
  // open step of Fela's and its sessions' state.
  function read(state) {
    const sessions = new Map(state.sessions.map((session) => [session.session_id, session]));
    const queued = new Set(state.queue.map((step) => step.item_id));
    const steps = new Map();
    for (const step of [...state.queue, ...state.ready_next]) if (!steps.has(step.item_id)) steps.set(step.item_id, step);
    // As the strip on Cockpit counts it: working only while the session's turn runs.
    const sessionWord = (id) => {
      const session = sessions.get(id);
      if (!session) return "stopped";
      if (session.state === "working" && session.working_now) return "working";
      return session.alive ? "idle" : "stopped";
    };
    // As Cockpit names a session: its name, else the repo it runs in.
    const sessionLabel = (id) => {
      const session = sessions.get(id);
      if (session && session.name) return session.name;
      const repo = ((session && session.cwd) || "").replace(/\/\.claude\/worktrees\/.*$/, "").split("/").filter(Boolean).pop();
      return repo ? `a session in ${repo}` : "a session";
    };
    const items = state.items.filter((item) => !item.archived).map((item) => {
      const agents = item.waiting_on.filter((entry) => entry.kind === "agent").map((entry) => ({
        name: sessionLabel(entry.who), state: sessionWord(entry.who),
      }));
      const others = item.waiting_on.filter((entry) => entry.kind !== "agent").map((entry) => entry.who);
      const working = item.sessions.filter((id) => sessionWord(id) === "working").length;
      return {
        item,
        stage: item.stage || "planning",
        agents,
        others,
        link: mainLink(item),
        step: steps.get(item.id) || null,
        queued: queued.has(item.id),
        sessions: item.sessions.length,
        working,
        lit: item.ball === "you" ? queued.has(item.id) : LIT[item.ball] || (item.ball !== "nobody" && working > 0),
      };
    });
    return { items, sessionWord, sessionLabel };
  }

  // The item's own PR or ticket: for a PR key its repo and number, for a ticket key its id; otherwise
  // the first link.
  function mainLink(item) {
    let label = null;
    if (item.key.startsWith("gh:")) label = item.key.slice(3).split("/").pop();
    else if (item.key.startsWith("linear:")) label = item.key.slice(7);
    else if (item.key.startsWith("slack:")) label = "Slack thread";
    const link = item.links.find((entry) => label && entry.label.startsWith(label)) || item.links[0];
    if (!link) return null;
    return { label: label || link.label, url: link.url };
  }

  // Part 1: the entries.

  function holderLine(entry) {
    const { item } = entry;
    if (item.ball === "you") return [entry.queued ? "in your queue" : "ready next", entry.step ? plain(entry.step.ask) : ""];
    if (item.ball === "agents") {
      const lead = entry.agents.length
        ? entry.agents.map((agent) => `${agent.name} (${agent.state})`).join(", ")
        : `${entry.sessions} session${entry.sessions === 1 ? "" : "s"}, ${entry.working} working`;
      return [lead, STAGE_WORDS[entry.stage], entry.link && entry.link.label];
    }
    if (item.ball === "bots" || item.ball === "people") return [entry.others.join(", "), STAGE_WORDS[entry.stage], entry.link && entry.link.label];
    if (item.ball === "shipping") return [STAGE_WORDS[entry.stage], entry.link && entry.link.label];
    return [STAGE_WORDS[entry.stage], item.project];
  }

  function metaLine(entry) {
    const parts = holderLine(entry).filter(Boolean);
    return h("span", { class: "entry-meta" },
      parts.map((part, at) => h("span", { class: at === 0 ? "entry-who" : null, text: part })));
  }

  function entryButton(entry, option) {
    const { item } = entry;
    const top = h("span", { class: "entry-top" },
      h("span", { class: "lamp" }),
      h("span", { class: "light-title", text: item.title }),
      h("span", { class: "light-age", text: age(item.updated_at), title: `Last changed ${item.updated_at}` }));
    const lines = [top];
    if (option === "A" || option === "C") lines.push(metaLine(entry));
    if (option === "C" && item.summary) lines.push(h("span", { class: "entry-summary", text: item.summary, title: item.summary }));
    if (option === "B") {
      const tag = item.ball === "shipping" ? entry.link && entry.link.label : STAGE_WORDS[entry.stage];
      if (tag) top.insertBefore(h("span", { class: "entry-tag", text: tag }), top.lastChild);
    }
    return h("a", {
      class: `light-item entry-${option}${entry.lit ? "" : " dim"}`,
      href: entry.link ? entry.link.url : "/#board",
      target: entry.link ? "_blank" : null,
      rel: "noopener",
    }, lines);
  }

  // Option B's holder for an entry: the person or release, the agent session, or the stage.
  function holderKey(entry) {
    const { item } = entry;
    if (item.ball === "you") return entry.queued ? "In your queue" : "Ready next";
    if (item.ball === "agents") return entry.agents.length ? entry.agents.map((agent) => agent.name).join(", ") : "Its sessions";
    if (item.ball === "bots" || item.ball === "people") return entry.others.join(", ") || "No one named";
    if (item.ball === "shipping") return STAGE_WORDS[entry.stage].replace(/^./, (first) => first.toUpperCase());
    return item.project || "No project";
  }

  function plateBody(entries, option) {
    if (option !== "B") return entries.map((entry) => entryButton(entry, option));
    const byHolder = new Map();
    for (const entry of entries) {
      const key = holderKey(entry);
      if (!byHolder.has(key)) byHolder.set(key, []);
      byHolder.get(key).push(entry);
    }
    // Holders with the most first; Fela's own plate keeps their queue above ready next.
    const holders = [...byHolder];
    if (entries[0].item.ball !== "you") holders.sort((one, other) => other[1].length - one[1].length);
    return holders.map(([key, list]) =>
      h("div", { class: "holder" },
        h("div", { class: "holder-head" }, h("span", { class: "holder-name", text: key }), h("b", { class: "holder-count", text: String(list.length) })),
        list.map((entry) => entryButton(entry, option))));
  }

  // As the strip counts: every item some group holds, done ones left out.
  const openCount = () => board.items.filter((entry) => BALL_NAME.has(entry.item.ball)).length;

  function groups() {
    return BALLS.map(([ball, label]) => ({
      ball,
      label,
      entries: board.items.filter((entry) => entry.item.ball === ball).sort((one, other) => other.lit - one.lit),
    })).filter((group) => group.entries.length > 0);
  }

  function plate(group, option) {
    const lit = group.entries.filter((entry) => entry.lit).length;
    const detail = group.ball === "agents" ? `${lit} working · ${group.entries.length - lit} idle` : "";
    const count = group.ball === "agents" ? lit : group.entries.length;
    return h("div", { class: `light-list plate-${option}` },
      h("div", { class: "light-head" },
        h("span", { class: "light-head-mark" }),
        h("span", { class: "light-naming" }, h("span", { class: "light-name", text: group.label }), detail && h("span", { class: "light-detail", text: detail })),
        h("b", { class: "light-count", text: String(count) })),
      plateBody(group.entries, option));
  }

  function drawEntries() {
    const option = view.entries;
    drawSwitch("entries-switch", ENTRY_OPTIONS, option, (id) => { view.entries = id; remember(); drawEntries(); });
    drawWhy("entries-why", ENTRY_OPTIONS.find((entry) => entry.id === option));
    const shown = groups();
    const strip = h("div", { class: "lights" },
      shown.map((group) => h("div", { class: `light-group ${group.ball}`, tabindex: "0", role: "group", "aria-label": `${group.label}: ${group.entries.length}` },
        h("span", { class: "light-mark" }),
        h("span", { class: "lamps", "aria-hidden": "true" }, group.entries.map((entry) => h("span", { class: `lamp${entry.lit ? "" : " dim"}` }))),
        plate(group, option))),
      h("span", { class: "lights-sum", text: `${openCount()} open` }));
    document.getElementById("strip").replaceChildren(strip);
    placeLists(strip);
    document.getElementById("plates").replaceChildren(...shown.map((group) =>
      h("div", { class: `plate-card light-group ${group.ball}` }, plate(group, option))));
  }

  // Each plate drops from its group's left edge, moved left as far as it needs to end inside the strip.
  function placeLists(strip) {
    const bounds = strip.getBoundingClientRect();
    for (const list of strip.querySelectorAll(".light-list")) {
      list.style.removeProperty("left");
      const left = list.parentElement.getBoundingClientRect().left;
      const over = left + list.offsetWidth - bounds.right;
      if (over > 0) list.style.left = `${-Math.round(Math.min(over, left - bounds.left))}px`;
    }
  }

  // Part 2: where work stands.

  function category(entry) {
    if (entry.stage !== "review") return CAT_AT.has(entry.stage) ? entry.stage : "planning";
    return entry.item.ball === "you" || entry.item.ball === "people" ? "review" : "ready";
  }

  // A ticket's PRs: an item keyed by a ticket is that ticket; a PR joins the first ticket it links.
  // Slack threads, notes and to-dos stand alone, since they often link tickets they only mention.
  function ticketOf(item) {
    if (item.key.startsWith("linear:")) return item.key.slice(7);
    if (!item.key.startsWith("gh:")) return null;
    for (const link of item.links) {
      const match = TICKET.exec(link.url);
      if (match) return match[1];
    }
    return null;
  }

  function pieces(byTicket, showDone) {
    const entries = board.items.filter((entry) => showDone || category(entry) !== "done");
    const units = new Map();
    for (const entry of entries) {
      const ticket = byTicket ? ticketOf(entry.item) : null;
      const key = ticket || entry.item.key;
      if (!units.has(key)) units.set(key, { key, ticket, parts: [] });
      units.get(key).parts.push(entry);
    }
    return [...units.values()].map((unit) => {
      const own = unit.parts.find((entry) => entry.item.key === `linear:${unit.ticket}`);
      const oldest = [...unit.parts].sort((one, other) => one.item.id - other.item.id)[0];
      // A ticket without its own item takes its name from the start of its oldest PR's title, when that
      // start is a name of two words or more ("Attraction combinator: …"); otherwise the whole title.
      const prefix = oldest.item.title.split(":")[0];
      const named = prefix !== oldest.item.title && prefix.includes(" ") ? prefix : oldest.item.title;
      const title = unit.parts.length === 1 ? unit.parts[0].item.title : own ? own.item.title : named;
      const open = unit.parts.filter((entry) => category(entry) !== "done");
      const at = Math.min(...(open.length ? open : unit.parts).map((entry) => CAT_AT.get(category(entry))));
      const sessions = new Set(unit.parts.flatMap((entry) => entry.item.sessions));
      return {
        ...unit,
        title,
        url: unit.ticket ? `https://linear.app/keeperdating/issue/${unit.ticket}` : unit.parts[0].link && unit.parts[0].link.url,
        cat: CATS[at].id,
        you: unit.parts.some((entry) => entry.item.ball === "you"),
        sessions: sessions.size,
        working: [...sessions].filter((id) => board.sessionWord(id) === "working").length,
        updated: unit.parts.map((entry) => entry.item.updated_at).sort().pop(),
        parts: unit.parts.sort((one, other) => CAT_AT.get(category(one)) - CAT_AT.get(category(other))),
      };
    }).sort((one, other) => (other.you - one.you) || (other.updated > one.updated ? 1 : -1));
  }

  function partHolder(entry) {
    const { item } = entry;
    if (item.ball === "you") return "you";
    if (entry.agents.length) return entry.agents.map((agent) => agent.name).join(", ");
    if (entry.others.length) return entry.others.join(", ");
    return "";
  }

  function sessionWords(unit) {
    if (!unit.sessions) return "";
    return `${unit.sessions} session${unit.sessions === 1 ? "" : "s"}${unit.working ? `, ${unit.working} working` : ""}`;
  }

  function unitTitle(unit) {
    return h("span", { class: "unit-title" },
      unit.you && h("span", { class: "you-mark", title: "A step of yours waits on it" }),
      h("a", { href: unit.url || "/#board", target: unit.url ? "_blank" : null, rel: "noopener", text: unit.title }),
      unit.ticket && h("span", { class: "chip ticket", text: unit.ticket }));
  }

  function stageChip(entry) {
    const stage = entry.stage;
    const cat = CATS[CAT_AT.get(category(entry))];
    return h("span", { class: `chip stage stage-${stage}`, title: cat.name, text: cat.word });
  }

  function partLine(entry) {
    return h("li", { class: `part ball-${entry.item.ball}` },
      h("span", { class: "lamp" }),
      h("span", { class: "part-title", text: entry.link && entry.link.label !== "Slack thread" && entry.item.key.startsWith("gh:") ? `${entry.link.label} · ${entry.item.title}` : entry.item.title }),
      stageChip(entry),
      partHolder(entry) && h("span", { class: "part-who", text: partHolder(entry) }));
  }

  function columns(units, showDone) {
    const cats = CATS.filter((cat) => showDone || cat.id !== "done");
    return h("div", { class: "cols" }, cats.map((cat) => {
      const here = units.filter((unit) => unit.cat === cat.id);
      return h("section", { class: `col cat-${cat.id}` },
        h("div", { class: "col-head" }, h("span", { class: "col-name", text: cat.name }), h("b", { class: "col-count", text: String(here.length) })),
        h("p", { class: "col-hint", text: cat.hint }),
        here.map((unit) => h("article", { class: `card${unit.you ? " you" : ""}` },
          unitTitle(unit),
          unit.parts.length > 1
            ? h("ul", { class: "parts" }, unit.parts.map(partLine))
            : h("p", { class: "card-who", text: [partHolder(unit.parts[0]), unit.parts[0].link && unit.parts[0].link.label].filter(Boolean).join(" · ") }),
          h("p", { class: "card-foot" }, h("span", { text: sessionWords(unit) }), h("span", { class: "light-age", text: age(unit.updated) })))));
    }));
  }

  function tracks(units, showDone) {
    const cats = CATS.filter((cat) => showDone || cat.id !== "done");
    const track = (cells) => h("div", { class: "track", "data-cells": String(cats.length) }, cells);
    const head = h("div", { class: "track-row track-head" },
      h("span", { class: "track-name", text: "Work" }),
      track(cats.map((cat) => h("span", { class: "track-cat", title: cat.hint }, h("span", { class: "long", text: cat.name }), h("span", { class: "short", text: cat.short })))));
    const rows = [];
    for (const cat of cats) {
      for (const unit of units.filter((entry) => entry.cat === cat.id)) {
        const ats = unit.parts.map((entry) => cats.indexOf(CATS[CAT_AT.get(category(entry))]));
        const low = Math.min(...ats);
        const high = Math.max(...ats);
        const cells = cats.map((_, at) => {
          const here = unit.parts.filter((entry, index) => ats[index] === at);
          return h("span", { class: `cell${at >= low && at <= high ? " span" : ""}${at === low ? " from" : ""}${at === high ? " to" : ""}` },
            here.map((entry) => h("span", { class: `dot ball-${entry.item.ball}`, title: `${entry.item.title}: ${STAGE_WORDS[entry.stage]}${partHolder(entry) ? `, with ${partHolder(entry)}` : ""}` })),
            here.length > 0 && h("span", { class: "cell-who", text: here.length > 1 ? `${here.length} PRs` : partHolder(here[0]) }));
        });
        rows.push(h("div", { class: `track-row unit${unit.you ? " you" : ""}`, "data-stage": cat.id },
          h("span", { class: "track-name" }, unitTitle(unit), h("span", { class: "unit-meta", text: [unit.parts.length > 1 ? `${unit.parts.length} parts` : unit.parts[0].link && unit.parts[0].link.label, sessionWords(unit), age(unit.updated)].filter(Boolean).join(" · ") })),
          track(cells)));
        if (unit.parts.length > 1) {
          for (const [index, entry] of unit.parts.entries()) {
            rows.push(h("div", { class: "track-row part-row", "data-stage": cat.id },
              h("span", { class: "track-name part-name", text: entry.link && entry.item.key.startsWith("gh:") ? `${entry.link.label} · ${entry.item.title}` : entry.item.title }),
              track(cats.map((_, at) => h("span", { class: "cell" },
                at === ats[index] && h("span", { class: `dot small ball-${entry.item.ball}` }),
                at === ats[index] && h("span", { class: "cell-who", text: partHolder(entry) }))))));
          }
        }
      }
    }
    return h("div", { class: "tracks" }, head, rows);
  }

  function sections(units, showDone) {
    const cats = CATS.filter((cat) => showDone || cat.id !== "done");
    return h("div", { class: "secs" }, cats.map((cat) => {
      const here = units.filter((unit) => unit.cat === cat.id);
      if (!here.length) return null;
      return h("section", { class: "sec", "data-stage": cat.id },
        h("div", { class: "section-head" }, h("h2", { text: cat.name }), h("span", { class: "group-count", text: String(here.length) }), h("span", { class: "hint", text: cat.hint })),
        h("ul", { class: "sec-list" }, here.map((unit) => h("li", { class: `sec-row${unit.you ? " you" : ""}` },
          h("div", { class: "sec-main" }, unitTitle(unit),
            h("span", { class: "sec-meta", text: [unit.parts.length === 1 ? partHolder(unit.parts[0]) : "", sessionWords(unit), age(unit.updated)].filter(Boolean).join(" · ") })),
          h("div", { class: "sec-parts" }, unit.parts.map((entry) => h("span", { class: `part-tag ball-${entry.item.ball}`, title: entry.item.title },
            h("span", { class: "lamp" }),
            h("span", { class: "part-label", text: entry.link ? entry.link.label : entry.item.title.slice(0, 24) }),
            stageChip(entry),
            unit.parts.length > 1 && partHolder(entry) && h("span", { class: "part-who", text: partHolder(entry) }))))))));
    }));
  }

  function drawCategories() {
    const box = document.getElementById("cats");
    box.replaceChildren(
      h("summary", { text: "The seven stages, and where each comes from" }),
      h("table", {},
        h("thead", {}, h("tr", {}, h("th", { text: "Stage" }), h("th", { text: "Your word" }), h("th", { text: "What puts work there" }), h("th", { text: "From what Cockpit stores" }))),
        h("tbody", {}, CATS.map((cat) => h("tr", {}, h("td", { text: cat.name }), h("td", { text: cat.fela || "–" }), h("td", { text: cat.hint }), h("td", { text: cat.from }))),
          h("tr", { class: "missing" }, h("td", { text: "Tested on dev" }), h("td", { text: "tested dev" }),
            h("td", { text: "Its session tried the change on dev" }),
            h("td", { text: "Not stored today: it needs a new stage that sessions set once they tested on dev" })))),
      h("p", { class: "cats-note", text: "PRs join the Linear ticket they link first. Slack threads, notes and to-dos stand alone, since they often link tickets they only mention. Ticket titles are not stored, so a ticket without its own item is named by the start of its oldest PR's title." }));
  }

  function drawStages() {
    const option = view.stages;
    drawSwitch("stages-switch", STAGE_OPTIONS, option, (id) => { view.stages = id; remember(); drawStages(); });
    drawWhy("stages-why", STAGE_OPTIONS.find((entry) => entry.id === option));
    const byTicket = document.getElementById("by-ticket").checked;
    const showDone = document.getElementById("show-done").checked;
    const units = pieces(byTicket, showDone);
    const draw = { 1: columns, 2: tracks, 3: sections }[option];
    document.getElementById("stage-view").replaceChildren(draw(units, showDone));
  }

  // Part 3: what changed. Each change says what changed, who did it and why, from what the board stores
  // today: an item's creation and its last update with the summary its session wrote, a step put for you
  // with its reason, a step you handed to a session with your message, and the log of closed work with
  // the closer's note. Where an item stood before is not stored; "Since your last visit" compares with
  // the groups this browser showed on a visit at least half an hour ago.

  const groupName = (ball) => BALL_NAME.get(ball) || "Done";

  function actor(by) {
    if (!by) return "";
    if (by === "fela") return "You";
    if (by === "agent:sweep") return "The sweep";
    if (by === "cockpit") return "Cockpit";
    return `The ${by.replace(/^agent:/, "")} session`;
  }

  function firstSentence(text) {
    const words = plain(text).replace(/\s+/g, " ").trim();
    const cut = words.search(/[.;!?](\s|$)/);
    const sentence = cut > 0 && cut < 200 ? words.slice(0, cut + 1).replace(/;$/, ".") : words;
    return sentence.length > 200 ? `${sentence.slice(0, 197).trimEnd()}…` : sentence;
  }

  // The browser keeps its last two visits, newest first. A visit less than half an hour after the
  // newest is the same visit (a reload while trying the options): it compares with the one before.
  function lastVisit() {
    let kept = [];
    try {
      const value = JSON.parse(localStorage.getItem(SEEN_KEY) || "[]");
      if (Array.isArray(value)) kept = value.filter((visit) => visit && visit.at && visit.balls);
    } catch {
      // Storage blocked: "Since your last visit" stays off; the rest works.
    }
    const same = kept.length > 0 && Date.parse(raw.now) - Date.parse(kept[0].at) < 30 * 60000;
    if (!same) {
      const balls = {};
      for (const entry of board.items) if (BALL_NAME.has(entry.item.ball)) balls[entry.item.id] = entry.item.ball;
      try {
        localStorage.setItem(SEEN_KEY, JSON.stringify([{ at: raw.now, balls }, ...kept].slice(0, 2)));
      } catch {
        // As above.
      }
    }
    return (same ? kept[1] : kept[0]) || null;
  }

  function windowStart() {
    if (view.window === "seen" && seen) return Date.parse(seen.at);
    return Date.parse(raw.now) - Number(view.window) * 3600000;
  }

  // Every change in the chosen window, newest first.
  function changes() {
    const since = windowStart();
    const after = (iso) => Boolean(iso) && Date.parse(iso) >= since;
    const before = view.window === "seen" && seen ? seen.balls : null;
    const entries = new Map(board.items.map((entry) => [entry.item.id, entry]));
    const items = new Map(raw.items.map((item) => [item.id, item]));
    const list = [];
    const byItem = new Map();
    const add = (change) => {
      list.push(change);
      if (!byItem.has(change.id)) byItem.set(change.id, change);
    };
    for (const step of [...raw.queue, ...raw.ready_next]) {
      const entry = entries.get(step.item_id);
      if (!entry) continue;
      const base = { id: entry.item.id, title: entry.item.title, to: "you" };
      if (after(step.created_at)) {
        add({ ...base, at: step.created_at, kind: "asks", what: `New for you: ${plain(step.ask)}`, who: actor(step.prepared_by || step.updated_by), why: firstSentence(step.why) });
      } else if (step.queued_at && after(step.queued_at) && raw.queue.includes(step)) {
        add({ ...base, at: step.queued_at, kind: "queued", what: `Moved up into your queue: ${plain(step.ask)}`, who: "Cockpit", why: "a place among your four freed up, and this was the strongest step waiting." });
      }
    }
    for (const step of raw.with_agents) {
      const entry = entries.get(step.item_id);
      if (!entry || step.updated_by !== "fela" || !after(step.updated_at)) continue;
      // A session's name is often its first prompt; a long one reads as "its session".
      const name = step.handoff && step.handoff.session_id ? board.sessionLabel(step.handoff.session_id) : "";
      const session = name && name.length <= 40 ? `“${name}”` : "its session";
      add({
        id: entry.item.id, title: entry.item.title, to: entry.item.ball, at: step.updated_at, kind: "handed",
        what: `You handed it to ${session}: ${plain(step.ask)}`, who: "Your message",
        why: step.handoff ? `“${firstSentence(step.handoff.text)}”` : "",
      });
    }
    const closedItems = new Set();
    for (const close of raw.closed_recently.log) {
      if (!after(close.closed_at)) continue;
      const whole = close.kind === "item";
      if (whole && closedItems.has(close.item_id)) continue;
      if (whole) closedItems.add(close.item_id);
      const item = items.get(close.item_id);
      add({
        id: close.item_id, title: close.item_title, at: close.closed_at,
        to: whole ? "done" : (entries.get(close.item_id) || { item: { ball: "done" } }).item.ball,
        kind: whole ? "closed" : "step-closed",
        wasOpen: whole && (before ? Boolean(before[close.item_id]) : !item || Date.parse(item.created_at) < since),
        what: whole ? `${close.action === "archived" ? "Archived" : "Finished"}: ${close.item_title}` : `Step ${close.action}: ${plain(close.ask)}`,
        who: actor(close.closed_by), why: close.note ? firstSentence(close.note) : "no reason given.",
      });
    }
    for (const entry of board.items) {
      const { item } = entry;
      if (!BALL_NAME.has(item.ball)) continue;
      const from = before ? before[item.id] : undefined;
      const fresh = before ? !from : after(item.created_at);
      if (fresh) {
        const back = before && !after(item.created_at);
        add({
          id: item.id, title: item.title, to: item.ball, kind: "new", at: back ? item.updated_at : item.created_at,
          what: `${back ? "Back on the overview" : "New"}: ${item.title}`,
          who: item.updated_at === item.created_at || back ? actor(item.updated_by) : "", why: firstSentence(item.summary),
        });
        continue;
      }
      const moved = Boolean(from) && from !== item.ball;
      const earlier = byItem.get(item.id);
      if (earlier) {
        if (moved) earlier.from = from;
        continue;
      }
      if (!moved && !after(item.updated_at)) continue;
      add({
        id: item.id, title: item.title, to: item.ball, from: moved ? from : null, at: item.updated_at,
        kind: moved ? "moved" : "updated",
        what: moved ? `Moved to ${groupName(item.ball)}: ${item.title}` : `Updated: ${item.title}`,
        who: actor(item.updated_by), why: firstSentence(item.summary),
      });
    }
    // Gone since the last visit with no closure logged: closed by you, or archived on the page.
    if (before) {
      for (const id of Object.keys(before).map(Number)) {
        if (entries.has(id) && BALL_NAME.has(entries.get(id).item.ball)) continue;
        if (byItem.has(id)) continue;
        const item = items.get(id);
        add({
          id, title: item ? item.title : `Item ${id}`, to: "done", kind: "closed", wasOpen: true,
          at: item ? item.updated_at : seen.at, what: `Closed: ${item ? item.title : `item ${id}`}`,
          who: item ? actor(item.updated_by) : "", why: item ? firstSentence(item.summary) : "",
        });
      }
    }
    return list.sort((one, other) => Date.parse(other.at) - Date.parse(one.at));
  }

  const CAME_IN = new Set(["new", "asks", "queued", "moved", "handed"]);

  function clock(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }

  function sinceWords() {
    if (view.window === "seen" && seen) return `since your last visit at ${clock(seen.at)}`;
    return `in the last ${view.window} hours`;
  }

  function changeRow(change) {
    return h("li", { class: `change change-${change.kind}` },
      h("span", { class: "change-time", text: clock(change.at) }),
      h("span", { class: "change-text" },
        h("span", { class: "change-what", text: change.what }),
        (change.who || change.why) && h("span", { class: "change-why" },
          change.who && h("b", { text: change.who }), change.who && change.why ? " · " : "", change.why || "")),
      h("span", {
        class: `change-to ball-${change.from || change.to}`,
        text: change.from ? `${groupName(change.from)} → ${groupName(change.to)}` : groupName(change.to),
      }));
  }

  function countDelta(list) {
    return {
      plus: list.filter((change) => change.kind === "new").length,
      minus: list.filter((change) => change.kind === "closed" && change.wasOpen).length,
    };
  }

  function deltaMarks({ plus, minus }) {
    return [
      plus > 0 && h("span", { class: "delta plus", text: `+${plus}` }),
      minus > 0 && h("span", { class: "delta minus", text: `−${minus}` }),
    ];
  }

  // The strip as today, with option X's marks when `marked`: the total's delta and each light's arrivals.
  function changeStrip(list, marked) {
    const shown = groups();
    const total = h("div", { class: "light-group sum-group", tabindex: "0", role: "group", "aria-label": `${openCount()} open` },
      h("span", { class: "lights-sum", text: `${openCount()} open` }),
      marked && deltaMarks(countDelta(list)),
      marked && sumCard(list));
    return h("div", { class: "lights change-lights" },
      shown.map((group) => {
        const came = new Set(list.filter((change) => change.to === group.ball && CAME_IN.has(change.kind)).map((change) => change.id)).size;
        return h("div", { class: `light-group ${group.ball}`, tabindex: "0", role: "group", "aria-label": `${group.label}: ${group.entries.length}` },
          h("span", { class: "light-mark" }),
          h("span", { class: "lamps", "aria-hidden": "true" }, group.entries.map((entry) => h("span", { class: `lamp${entry.lit ? "" : " dim"}` }))),
          marked && came > 0 && h("span", { class: "delta plus came", title: `${came} came in ${sinceWords()}`, text: `+${came}` }),
          changePlate(group, marked ? list : []));
      }),
      total);
  }

  // A group's plate: what changed first, each with who and why under its title, then the rest as today.
  function changePlate(group, list) {
    const latest = new Map();
    for (const change of list) if (change.to === group.ball && !latest.has(change.id)) latest.set(change.id, change);
    const changed = group.entries.filter((entry) => latest.has(entry.item.id));
    const rest = group.entries.filter((entry) => !latest.has(entry.item.id));
    return h("div", { class: "light-list plate-changes" },
      h("div", { class: "light-head" },
        h("span", { class: "light-head-mark" }),
        h("span", { class: "light-naming" },
          h("span", { class: "light-name", text: group.label }),
          changed.length > 0 && h("span", { class: "light-detail", text: `${changed.length} changed ${sinceWords()}` })),
        h("b", { class: "light-count", text: String(group.entries.length) })),
      changed.map((entry) => {
        const change = latest.get(entry.item.id);
        return h("a", { class: "light-item entry-A changed", href: "/#board" },
          h("span", { class: "entry-top" },
            h("span", { class: "lamp" }),
            h("span", { class: "light-title", text: entry.item.title }),
            h("span", { class: "light-age", text: age(change.at) })),
          h("span", { class: "entry-why" },
            h("span", { class: "entry-kind", text: change.from ? `from ${groupName(change.from)}` : kindWord(change.kind) }),
            `${change.who ? `${change.who}: ` : ""}${change.why || change.what}`));
      }),
      rest.map((entry) => entryButton(entry, "today")));
  }

  function kindWord(kind) {
    return { new: "new", asks: "asks you", queued: "your queue", handed: "handed over", moved: "moved", updated: "updated", "step-closed": "step closed" }[kind] || kind;
  }

  // Option X's card on the total: what came and went, then a count of the other changes.
  function sumCard(list) {
    const { plus, minus } = countDelta(list);
    const counted = list.filter((change) => change.kind === "new" || (change.kind === "closed" && change.wasOpen));
    const others = list.length - counted.length;
    return h("div", { class: "light-list plate-sum" },
      h("div", { class: "light-head" },
        h("span", { class: "light-naming" },
          h("span", { class: "light-name", text: `${openCount()} open` }),
          h("span", { class: "light-detail", text: `${plus} new and ${minus} closed ${sinceWords()}` })),
        h("b", { class: "light-count", text: `${plus > minus ? "+" : plus < minus ? "−" : "±"}${Math.abs(plus - minus)}` })),
      counted.length > 0
        ? h("ol", { class: "changes" }, counted.map(changeRow))
        : h("p", { class: "change-none", text: `Nothing came or went ${sinceWords()}.` }),
      others > 0 && h("p", { class: "change-more", text: `${others} other change${others === 1 ? "" : "s"}: point at a light to see its own.` }));
  }

  function feed(list, limit) {
    const shown = limit ? list.slice(0, limit) : list;
    const hours = new Map();
    for (const change of shown) {
      const hour = new Date(change.at);
      hour.setMinutes(0, 0, 0);
      const key = hour.toISOString();
      if (!hours.has(key)) hours.set(key, []);
      hours.get(key).push(change);
    }
    return h("div", { class: "feed" },
      [...hours].map(([hour, changesInHour]) => h("section", { class: "feed-hour" },
        h("h4", { text: clock(hour) }),
        h("ol", { class: "changes" }, changesInHour.map(changeRow)))),
      limit && list.length > limit && h("button", {
        type: "button", class: "button small", text: `Show all ${list.length}`,
        onclick: (event) => event.currentTarget.parentElement.replaceWith(feed(list, 0)),
      }));
  }

  // Option Z: plays the last eight changes, oldest first. A lamp travels from where the item was (the
  // edge of the strip when that is not known) to its group, which pulses while a caption explains it.
  let playing = null;

  function play(list, strip, caption) {
    if (playing) clearTimeout(playing);
    const queue = list.slice(0, 8).reverse();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const cell = (ball) => strip.querySelector(ball === "done" ? ".sum-group" : `.light-group.${ball}`) || strip.querySelector(".sum-group");
    const next = (at) => {
      for (const old of document.querySelectorAll(".flying")) old.remove();
      for (const old of strip.querySelectorAll(".pulse")) old.classList.remove("pulse");
      if (at >= queue.length) {
        caption.replaceChildren(h("span", { class: "caption-done", text: `That was the last ${queue.length} ${sinceWords()}.` }));
        playing = null;
        return;
      }
      const change = queue[at];
      const target = cell(change.to);
      const source = change.from ? cell(change.from) : null;
      caption.replaceChildren(
        h("span", { class: "caption-count", text: `${at + 1} of ${queue.length} · ${clock(change.at)}` }),
        h("span", { class: "change-what", text: change.what }),
        h("span", { class: "change-why" }, change.who && h("b", { text: change.who }), change.who && change.why ? " · " : "", change.why || ""));
      if (!still) {
        const end = target.getBoundingClientRect();
        const start = source ? source.getBoundingClientRect() : strip.getBoundingClientRect();
        const lamp = h("span", { class: `flying ball-${change.to}`, "aria-hidden": "true" });
        lamp.style.left = `${start.left + (source ? start.width / 2 : 0)}px`;
        lamp.style.top = `${start.top + start.height / 2}px`;
        document.body.append(lamp);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          lamp.style.transform = `translate(${end.left + end.width / 2 - parseFloat(lamp.style.left)}px, ${end.top + end.height / 2 - parseFloat(lamp.style.top)}px)`;
        }));
      }
      target.classList.add("pulse");
      playing = setTimeout(() => next(at + 1), 3600);
    };
    next(0);
  }

  function drawChanges() {
    const option = view.changes;
    drawSwitch("changes-switch", CHANGE_OPTIONS, option, (id) => { view.changes = id; remember(); drawChanges(); });
    document.getElementById("changes-window").replaceChildren(...WINDOWS.map(([id, label]) => h("button", {
      type: "button",
      class: `button small${id === view.window ? " on" : ""}`,
      "aria-pressed": String(id === view.window),
      disabled: id === "seen" && !seen,
      title: id === "seen" && !seen ? "Comes on your next visit, half an hour or more from your first" : null,
      onclick: () => { view.window = id; drawChanges(); },
    }, id === "seen" && seen ? `${label} (${clock(seen.at)})` : label)));
    drawWhy("changes-why", CHANGE_OPTIONS.find((entry) => entry.id === option));
    if (playing) clearTimeout(playing);
    playing = null;
    for (const old of document.querySelectorAll(".flying")) old.remove();
    const list = changes();
    const strip = changeStrip(list, option === "X");
    document.getElementById("changes-strip").replaceChildren(strip);
    placeLists(strip);
    const below = document.getElementById("changes-below");
    if (option === "X") {
      const cards = [h("div", { class: "plate-card light-group sum-group" }, sumCard(list))];
      for (const group of groups()) {
        if (list.some((change) => change.to === group.ball)) cards.push(h("div", { class: `plate-card light-group ${group.ball}` }, changePlate(group, list)));
      }
      below.replaceChildren(h("p", { class: "lede-small", text: "The same cards, laid open: pointing at the count or a light shows them on the overview." }), h("div", { class: "plates" }, cards));
    } else if (option === "Y") {
      below.replaceChildren(
        h("h3", { class: "feed-title", text: `What changed ${sinceWords()} · ${list.length}` }),
        list.length > 0 ? feed(list, 12) : h("p", { class: "change-none", text: `Nothing changed ${sinceWords()}.` }));
    } else {
      const caption = h("div", { class: "caption", "aria-live": "polite" },
        h("span", { class: "caption-done", text: `Press Play to see the last ${Math.min(8, list.length)} changes ${sinceWords()}.` }));
      below.replaceChildren(
        h("div", { class: "player" },
          h("button", { type: "button", class: "button", id: "play-changes", text: "Play", disabled: list.length === 0, onclick: () => play(list, strip, caption) }),
          caption),
        h("p", { class: "lede-small", text: "On the overview each change plays as it arrives; Play replays the ones you missed." }));
    }
  }

  // Shared parts.

  function drawSwitch(id, options, chosen, pick) {
    document.getElementById(id).replaceChildren(...options.map((option) => h("button", {
      type: "button",
      class: `button small${option.id === chosen ? " on" : ""}`,
      "aria-pressed": String(option.id === chosen),
      onclick: () => pick(option.id),
    }, option.name, option.recommended && h("span", { class: "recommended", text: "recommended" }))));
  }

  function drawWhy(id, option) {
    document.getElementById(id).replaceChildren(
      h("div", { class: "why-col" }, h("b", { text: "For" }), h("ul", {}, option.for.map((line) => h("li", { text: line })))),
      h("div", { class: "why-col" }, h("b", { text: "Against" }), h("ul", {}, option.against.map((line) => h("li", { text: line })))));
  }

  function remember() {
    const query = new URLSearchParams({ entries: view.entries, stages: view.stages, changes: view.changes });
    history.replaceState(null, "", `${location.pathname}?${query}${location.hash}`);
  }

  async function start() {
    const response = await fetch("/api/state", { credentials: "same-origin" });
    if (response.status === 401) {
      location.href = "/auth/google";
      return;
    }
    if (!response.ok) throw new Error(`GET /api/state: HTTP ${response.status}`);
    raw = await response.json();
    board = read(raw);
    seen = lastVisit();
    drawEntries();
    drawCategories();
    drawStages();
    drawChanges();
    for (const id of ["by-ticket", "show-done"]) document.getElementById(id).addEventListener("change", drawStages);
    window.addEventListener("resize", () => {
      placeLists(document.querySelector("#strip .lights"));
      placeLists(document.querySelector("#changes-strip .lights"));
    });
  }

  start().catch((error) => {
    console.error("The overview options could not load the board:", error);
    document.querySelector(".preview").prepend(h("p", { class: "load-error", text: `Could not load the board: ${error.message}. Reload the page to try again.` }));
  });
})();
