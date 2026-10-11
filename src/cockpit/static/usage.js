"use strict";

// The Usage page (SPEC SESSION-9): Claude use per session and per skill over a period, counted from the Claude
// Code transcripts on the devbox (spend.py). Every figure comes in three measures: the cost at API list prices,
// the share of one account's weekly limit it stands for, and that share at the plan's price (400 % = $200).
// The tables sort by any column; the page checks for new numbers every minute.

const POLL_MS = 60e3;
// While Cockpit has just started and is still reading the transcripts, the page asks again this soon.
const COUNTING_MS = 5e3;
const PERIODS = [1, 7, 30];
const TOP_ROWS = 25;
// Token kinds in the order a call uses them, with what each one is.
const KINDS = [
  ["fresh", "Uncached input", "Input read without the prompt cache, at the full input price."],
  ["cache_write", "Cache writes", "Input written to the prompt cache: 1.25 times the input price to keep it 5 minutes, 2 times to keep it an hour."],
  ["cache_read", "Cache reads", "Input read back from the prompt cache, at a twentieth of the input price on Opus 5.5."],
  ["output", "Output", "What Claude wrote, thinking included."],
];
// What started a turn (spend.py ORIGINS): its name on the page and what it covers.
const ORIGINS = {
  typed: ["Typed prompt", "in a terminal, not sent by Cockpit or an agent"],
  user_cockpit: ["Your message on Cockpit", "your answers and replies to steps"],
  sweep: ["Cockpit woke the sweeper", "sweeps, checks and pauses, also from Update"],
  sweeper_asks: ["The sweeper asked a session", "mostly to get an item ready"],
  session_asks: ["Another session asked", "through Cockpit or Claude Code"],
  cockpit: ["Cockpit's own notice", "Run results, usage back after a limit, archived steps"],
  script: ["A script", "claude -p runs"],
  unknown: ["Prompt not read", "such as a copy of a session"],
};
// A session's kind (spend.py KINDS_OF_SESSION): its name on the page and what it covers.
const SESSION_KINDS = {
  sweeper: ["The sweeper", "the session Cockpit sends sweeps, checks and pauses"],
  sweeper_started: ["Started by the sweeper", "first prompt from the sweeper"],
  user_cockpit: ["Started by you on Cockpit", "first prompt your message on Cockpit"],
  session_started: ["Started by another session", "first prompt from another agent"],
  cockpit_started: ["Started by Cockpit", "first prompt one of Cockpit's own notices"],
  terminal: ["Started in a terminal", "first prompt typed"],
  script: ["Scripts", "claude -p runs"],
  unknown: ["Prompt not read", "no prompt of it was read"],
};
// The most expensive turns shown before "Show all".
const TOP_TURN_ROWS = 10;
const ui = {
  days: daysFromUrl(), data: null,
  sort: { origins: "usd", session_kinds: "usd", sessions: "usd", skills: "usd" },
  all: { origins: false, session_kinds: false, top: false, sessions: false, skills: false },
};
let timer = null;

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

async function api(path) {
  const response = await fetch(path, { credentials: "same-origin" });
  if (response.status === 401) {
    location.href = "/auth/google";
    throw new Error("Signed out");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || `Cockpit answered ${response.status}`);
  return data;
}

function daysFromUrl() {
  const days = Number(new URLSearchParams(location.search).get("days"));
  return PERIODS.includes(days) ? days : 7;
}

function fill(id, ...children) {
  document.getElementById(id).replaceChildren(...children.flat().filter(Boolean));
}

// A section's placard, as on the Cockpit page, with a line on how to read the section beside it.
function head(id, title, hint) {
  return h("div", { class: "section-head" }, h("h2", { id, text: title }), h("span", { class: "hint", text: hint }));
}

// $6,349 / $138 / $4.20 / $0.02: cents only where they matter.
function dollars(usd) {
  const digits = usd < 10 ? 2 : 0;
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

// 276 % / 4.3 % / 0.04 %.
function percent(value) {
  const digits = value < 1 ? 2 : value < 10 ? 1 : 0;
  return `${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} %`;
}

// 12.1 B / 420 M / 52.2 M / 175 k / 950.
function tokens(count) {
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "k"]]) {
    if (count >= size) {
      const value = count / size;
      return `${value.toLocaleString("en-US", { maximumFractionDigits: value < 100 ? 1 : 0 })} ${unit}`;
    }
  }
  return String(count);
}

// "Sat 11 Oct, 14:05" in this browser's time.
function moment(iso) {
  return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}

function clock(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

// A bar of cost split by token kind; `scale` is the cost that fills the whole width. The widths go through
// the style object: Cockpit's content policy refuses style attributes.
function kindBar(use, scale) {
  return h("span", { class: "kind-bar", "aria-hidden": "true" }, KINDS.map(([kind]) => {
    const part = h("span", { class: `kind-${kind}` });
    part.style.width = `${scale ? (use.usd_by_kind[kind] / scale) * 100 : 0}%`;
    return part;
  }));
}

function useTitle(use) {
  return [
    `${dollars(use.usd)} at API list prices`,
    `${percent(use.week_percent)} of one account's weekly limit`,
    `${dollars(use.plan_usd)} at the plan's price`,
    "",
    ...KINDS.map(([kind, label]) => `${label}: ${tokens(use.tokens[kind])} tokens, ${dollars(use.usd_by_kind[kind])}`),
    `${use.calls.toLocaleString("en-US")} calls`,
    `Subagents: ${dollars(use.subagent_usd)}; after background tasks: ${dollars(use.woken_usd)}`,
  ].join("\n");
}

// The parts of a cost that subagents and the work after background tasks make up, as table columns.
const SHARE_COLUMNS = [
  { key: "subagent_usd", label: "Subagents", title: "The part of the API price that subagents' calls cost", value: (row) => row.use.subagent_usd, show: dollars },
  {
    key: "woken_usd", label: "After tasks",
    title: "The part of the API price spent after a background command or subagent finished and woke the session",
    value: (row) => row.use.woken_usd, show: dollars,
  },
];

function renderTotals(data) {
  const use = data.total;
  const turns = data.sessions.reduce((sum, row) => sum + row.turns, 0);
  const readout = (value, label, title) => h("div", { class: "spend-readout", title },
    h("span", { class: "spend-figure", text: value }), h("span", { class: "spend-label", text: label }));
  fill("spend-totals",
    readout(dollars(use.usd), "at API list prices", "What these calls would cost bought through the Claude API."),
    readout(percent(use.week_percent), "of one account's weekly limit",
      `${dollars(data.week_list_usd)} of use at list prices fills one Max 20x account's 7-day limit (measured in October 2026).`),
    readout(dollars(use.plan_usd), "at the plan's price",
      `400 % of a weekly limit is a month of one account, which costs $200 on the plan, so 1 % of a week is ${dollars(data.plan_usd_per_percent)}.`),
    h("p", { class: "spend-count", text: `${use.calls.toLocaleString("en-US")} calls in ${turns.toLocaleString("en-US")} turns of ${data.sessions.length} sessions. `
      + `Subagents cost ${dollars(use.subagent_usd)} of it, and the work after background tasks finished ${dollars(use.woken_usd)}.` }));
}

function renderKinds(data) {
  const use = data.total;
  fill("spend-kinds",
    head("kinds-title", "Cost by token kind", "Every call reads its input, from the prompt cache or not, and writes output."),
    h("div", { class: "kinds-strip" }, kindBar(use, use.usd)),
    h("table", { class: "spend-table kinds-table" },
      h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Tokens" }), h("th", { scope: "col", text: "Count" }), h("th", { scope: "col", text: "Cost" }), h("th", { scope: "col", text: "Share" }))),
      h("tbody", {}, KINDS.map(([kind, label, meaning]) => h("tr", {},
        h("th", { scope: "row", title: meaning }, h("span", { class: `kind-key kind-${kind}`, "aria-hidden": "true" }), label),
        h("td", { text: tokens(use.tokens[kind]) }),
        h("td", { text: dollars(use.usd_by_kind[kind]) }),
        h("td", { text: percent(use.usd ? (use.usd_by_kind[kind] / use.usd) * 100 : 0) }))))));
}

// The fields of a use, besides the token kinds, that add up.
const SUMMED = ["usd", "week_percent", "plan_usd", "calls", "subagent_usd", "woken_usd"];

// The hours summed into days of this browser's time zone, oldest first.
function localDays(hours) {
  const days = new Map();
  for (const { hour, use } of hours) {
    const start = new Date(hour);
    const key = `${start.getFullYear()}-${start.getMonth()}-${start.getDate()}`;
    if (!days.has(key)) {
      days.set(key, { start, use: { ...Object.fromEntries(SUMMED.map((field) => [field, 0])), tokens: Object.fromEntries(KINDS.map(([kind]) => [kind, 0])), usd_by_kind: Object.fromEntries(KINDS.map(([kind]) => [kind, 0])) } });
    }
    const day = days.get(key).use;
    for (const field of SUMMED) day[field] += use[field];
    for (const [kind] of KINDS) {
      day.tokens[kind] += use.tokens[kind];
      day.usd_by_kind[kind] += use.usd_by_kind[kind];
    }
  }
  return [...days.values()];
}

function renderDays(data) {
  const days = localDays(data.hours);
  const most = Math.max(0, ...days.map((day) => day.use.usd));
  fill("spend-days",
    head("days-title", "Per day", "In this browser's time zone."),
    days.length
      ? h("table", { class: "spend-table days-table" },
          h("tbody", {}, days.map((day) => h("tr", { title: useTitle(day.use) },
            h("th", { scope: "row", text: day.start.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }) }),
            h("td", { class: "bar-cell" }, kindBar(day.use, most)),
            h("td", { text: dollars(day.use.usd) }),
            h("td", { text: percent(day.use.week_percent) })))))
      : h("p", { class: "note", text: "No Claude use in this period." }));
}

// A sortable table of rows that carry `use`; `label` heads the name column, `lead` gives a row's name cell,
// `extra` the columns that come before the token counts.
function useTable(name, label, rows, lead, extra) {
  const columns = [
    ...extra,
    ...KINDS.map(([kind, kindLabel, meaning]) => ({ key: kind, label: kindLabel, title: meaning, value: (row) => row.use.tokens[kind], show: tokens })),
    { key: "usd", label: "API price", title: "The cost at API list prices", value: (row) => row.use.usd, show: dollars },
    { key: "week_percent", label: "% of a week", title: "The share of one account's weekly limit", value: (row) => row.use.week_percent, show: percent },
    { key: "plan_usd", label: "Plan price", title: "That share at the plan's price: 400 % of a week is $200", value: (row) => row.use.plan_usd, show: dollars },
    { key: "per_turn", label: "Per turn", title: "The API price per turn", value: (row) => row.use.usd / Math.max(1, row.turns), show: dollars },
    ...SHARE_COLUMNS,
  ];
  const sortBy = columns.find((column) => column.key === ui.sort[name]) || columns.find((column) => column.key === "usd");
  const sorted = [...rows].sort((a, b) => sortBy.value(b) - sortBy.value(a));
  const shown = ui.all[name] ? sorted : sorted.slice(0, TOP_ROWS);
  const header = (column) => h("th", { scope: "col", title: column.title, "aria-sort": column === sortBy ? "descending" : null },
    h("button", { type: "button", class: "sort-key", onclick: () => { ui.sort[name] = column.key; render(); } }, column.label));
  return [
    h("div", { class: "table-scroll" },
      h("table", { class: `spend-table ${name}-table` },
        h("thead", {}, h("tr", {}, h("th", { scope: "col", class: "name-col", text: label }), columns.map(header))),
        h("tbody", {}, shown.map((row) => h("tr", {},
          h("th", { scope: "row", class: "name-col", title: useTitle(row.use) }, lead(row)),
          columns.map((column) => h("td", { class: column === sortBy ? "sorted" : null, text: column.show(column.value(row)) }))))))),
    rows.length > TOP_ROWS && h("button", { type: "button", class: "link-button", onclick: () => { ui.all[name] = !ui.all[name]; render(); } },
      ui.all[name] ? "Show fewer" : `Show all ${rows.length}`),
  ];
}

const TURNS_COLUMN = { key: "turns", label: "Turns", title: "Prompts that started work in this period", value: (row) => row.turns, show: String };
const SESSIONS_COLUMN = { key: "sessions", label: "Sessions", title: "Sessions with such a turn", value: (row) => row.sessions, show: String };

// A row's name and what it covers, from one of the label maps above.
function named(labels, key) {
  const [name, meaning] = labels[key] || [key, ""];
  return [h("span", { class: "row-name", text: name }), h("span", { class: "row-meta", text: meaning })];
}

function renderOrigins(data) {
  fill("spend-origins",
    head("origins-title", "What started the work", "Each turn counts under the prompt that started it, with its subagents and the work after its background tasks finished."),
    data.origins.length
      ? useTable("origins", "Started by", data.origins, (row) => named(ORIGINS, row.origin), [TURNS_COLUMN, SESSIONS_COLUMN])
      : h("p", { class: "note", text: "No turns in this period." }));
}

function renderSessionKinds(data) {
  fill("spend-session-kinds",
    head("session-kinds-title", "Kinds of session", "A session's kind comes from its first prompt; the sweeper is the session Cockpit wakes."),
    data.session_kinds.length
      ? useTable("session_kinds", "Kind", data.session_kinds, (row) => named(SESSION_KINDS, row.kind), [
          { key: "sessions", label: "Sessions", title: "Sessions of this kind that used Claude in this period", value: (row) => row.sessions, show: String },
          TURNS_COLUMN,
        ])
      : h("p", { class: "note", text: "No session used Claude in this period." }));
}

// The prompt without the line Cockpit puts before a message, on one line.
function promptLine(prompt) {
  return prompt.replace(/^Message from [^\n]*\n\n/, "").replace(/\s+/g, " ").trim();
}

function renderTop(data) {
  const names = new Map(data.sessions.map((row) => [row.session_id, row.name || row.session_id]));
  const turns = ui.all.top ? data.top_turns : data.top_turns.slice(0, TOP_TURN_ROWS);
  const columns = [
    ["Started by", null, "text-col"], ["Skills", null, "text-col"], ["API price", "The cost at API list prices", null],
    ["% of a week", "The share of one account's weekly limit", null], ...SHARE_COLUMNS.map((column) => [column.label, column.title, null]),
  ];
  fill("spend-top",
    head("top-title", "Most expensive turns", "One prompt and all the work it set off. Hover a turn for its prompt and token counts."),
    turns.length
      ? [
          h("div", { class: "table-scroll" },
            h("table", { class: "spend-table top-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col", class: "name-col", text: "Turn" }),
                columns.map(([label, title, cls]) => h("th", { scope: "col", class: cls, title, text: label })))),
              h("tbody", {}, turns.map((turn) => h("tr", {},
                h("th", { scope: "row", class: "name-col", title: `${turn.prompt}\n\n${useTitle(turn.use)}` },
                  h("span", { class: "row-name", text: names.get(turn.session_id) || turn.session_id }),
                  h("span", { class: "row-meta", text: `${moment(turn.start)} · ${promptLine(turn.prompt) || "no prompt"}` })),
                h("td", { class: "text-col", text: (ORIGINS[turn.origin] || [turn.origin])[0] }),
                h("td", { class: turn.skills.length ? "text-col" : "text-col none", text: turn.skills.join(", ") || "none" }),
                h("td", { class: "sorted", text: dollars(turn.use.usd) }),
                h("td", { text: percent(turn.use.week_percent) }),
                SHARE_COLUMNS.map((column) => h("td", { text: column.show(column.value(turn)) }))))))),
          data.top_turns.length > TOP_TURN_ROWS && h("button", { type: "button", class: "link-button", onclick: () => { ui.all.top = !ui.all.top; render(); } },
            ui.all.top ? "Show fewer" : `Show all ${data.top_turns.length}`),
        ]
      : h("p", { class: "note", text: "No turns in this period." }));
}

function renderSessions(data) {
  const folder = (cwd) => cwd.split("/").filter(Boolean).pop() || cwd;
  fill("spend-sessions",
    head("sessions-title", "Sessions", "Each session counts its subagents. Click a column to sort by it."),
    data.sessions.length
      ? useTable("sessions", "Session", data.sessions,
          (row) => [h("span", { class: "row-name", text: row.name || row.session_id }),
            h("span", { class: "row-meta", text: `${(SESSION_KINDS[row.kind] || [row.kind])[0]} · ${folder(row.cwd)} · ${row.session_id.slice(0, 8)} · last call ${moment(row.last)}` })],
          [TURNS_COLUMN])
      : h("p", { class: "note", text: "No session used Claude in this period." }));
}

function renderSkills(data) {
  fill("spend-skills",
    head("skills-title", "Skills", "A skill counts the turns that loaded it, from that prompt to the next. A turn that loaded two skills splits its cost between them."),
    data.skills.length
      ? useTable("skills", "Skill", data.skills,
          (row) => [h("span", { class: row.skill ? "row-name" : "row-name none", text: row.skill || "No skill loaded" })],
          [{ ...TURNS_COLUMN, title: "Turns that loaded the skill" }, SESSIONS_COLUMN])
      : h("p", { class: "note", text: "No skill was loaded in this period." }));
}

function render() {
  const data = ui.data;
  for (const button of document.querySelectorAll(".spend-periods button")) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.days) === ui.days));
  }
  if (!data) return;
  fill("spend-lede", `Claude Code's calls since ${moment(data.since)}, read from the session transcripts on the devbox. Updated ${clock(data.ready_at)}.`);
  renderTotals(data);
  renderKinds(data);
  renderDays(data);
  renderOrigins(data);
  renderSessionKinds(data);
  renderTop(data);
  renderSessions(data);
  renderSkills(data);
  fill("spend-method",
    `List prices per million tokens on Opus 5.5: $4 input, $20 output, $0.20 for a cache read. `
    + `One account's weekly limit is about ${dollars(data.week_list_usd)} of that, so 100 % is ${dollars(data.week_list_usd)}; `
    + `400 % is a month of one account, the plan's $200. A turn runs from one prompt to the next; a subagent's calls count in the turn it started in, `
    + `and so does the work after a background command or subagent finished and woke the session.`);
  const banner = data.unpriced_models.length
    ? h("div", { class: "banner fail", text: `Calls to ${data.unpriced_models.join(", ")} are left out: Cockpit has no price for them.` })
    : null;
  document.getElementById("banner").replaceChildren(...[banner].filter(Boolean));
}

async function load() {
  clearTimeout(timer);
  let wait = POLL_MS;
  try {
    const data = await api(`/api/spend?days=${ui.days}`);
    if (data.ready_at) {
      ui.data = data;
      render();
    } else {
      fill("spend-lede", "Reading the session transcripts. Cockpit does this once after it starts, in about half a minute.");
      wait = COUNTING_MS;
    }
  } catch (error) {
    document.getElementById("banner").replaceChildren(h("div", { class: "banner fail", text: `Usage did not load: ${error.message}` }));
  }
  timer = setTimeout(load, wait);
}

for (const button of document.querySelectorAll(".spend-periods button")) {
  button.addEventListener("click", () => {
    ui.days = Number(button.dataset.days);
    const url = new URL(location.href);
    url.searchParams.set("days", String(ui.days));
    history.replaceState(null, "", url);
    render();
    load();
  });
}
render();
load();
