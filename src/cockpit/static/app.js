"use strict";

// Cockpit's page: polls /api/state and renders it. Every text field goes in with
// textContent; only the server's *_html fields (Markdown rendered without raw
// HTML, links allowlisted) use innerHTML.

const POLL_MS = 5000;
const RERENDER_MS = 60000;
// A press longer than this is no click (a long press to select, or a lost release): redraws go ahead.
const PRESS_HOLD_MS = 3000;
const PRESS_CLICK_WAIT_MS = 400;
const QUEUE_TOP = 6;
const SESSIONS_TOP = 10;
const MESSAGES_TOP = 5;
// A message's delivery state, as its dot's tooltip.
const MESSAGE_STATES = {
  queued: "Queued: it goes out when the session can take it",
  sending: "Sending",
  sent: "Sent",
};
// A line-2 row shows this many tags (one on a phone); "+N" stands for the rest.
const ROW_TAGS = 2;
const TOAST_MS = 8000;
// Phones get the one-row action bar; touch screens get no key hints.
const PHONE = window.matchMedia("(max-width: 640px)");
const TOUCH = window.matchMedia("(hover: none)");
const BALLS = [
  ["you", "Waiting on you"],
  ["agents", "With agents"],
  ["bots", "With review bots"],
  ["people", "With other people"],
  ["shipping", "Shipping"],
  ["nobody", "No one has the next move"],
  ["planning", "Planning"],
  ["done", "Done this week"],
];
// Groups that start collapsed: Next up and Then already show Fela's steps.
const BALLS_COLLAPSED = new Set(["you", "done"]);
const PATTERN_DAYS = 14;
const STAGE_LABELS = {
  planning: "planning", building: "building", review: "in review",
  dev: "on dev", staging: "on staging", prod: "in prod", done: "done",
};
// Fela's own actions that change the order; after one, the queue takes the server's order again.
const ORDER_ACTIONS = new Set(["done", "dismiss", "reopen", "pin", "unpin", "move", "raise", "lower", "snooze"]);
const SEEN_KEY = "cockpit.seenBefore";
const DRAFTS_KEY = "cockpit.drafts";
const SENT_KEY = "cockpit.sent";
// rank.py's NUDGE_STEP and NUDGE_LIMIT: what one Raise or Lower adds, and how far they go.
const NUDGE_STEP = 15;
const NUDGE_LIMIT = 30;
const FLIGHT_MS = 520;
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)");

const ui = {
  state: null,
  fingerprint: "",
  renderedAt: 0,
  lastOk: null,
  error: "",
  order: null,
  orderChanged: false,
  next: null,
  expanded: new Set(),
  open: new Set(),
  closed: new Set(),
  drafts: new Map(readStored(DRAFTS_KEY, [])),
  choices: new Map(),
  busy: new Set(),
  showAllQueue: false,
  showAllSessions: false,
  showAllMessages: false,
  seenBefore: readStored(SEEN_KEY, null),
  pendingRender: false,
  // When Fela pressed a pointer that has not yet clicked (performance.now()), or null; redraws wait for the click.
  pressedAt: null,
  releaseTimer: null,
  // Per permission request id: why the server refused Fela's last answer, shown on the card.
  requestErrors: new Map(),
  // Set by Fela's own actions: the next render redraws every section, even the one they are in.
  actionRender: false,
  refreshing: false,
  refreshAgain: false,
  toastTimer: null,
  // Set when a redraw removed the box Fela was typing in: keys they go on
  // typing must not trigger the d/x/z shortcuts. Cleared by their next click or focus.
  focusLost: false,
  patterns: null,
  patternsError: "",
  permissions: null,
  permissionsError: "",
  // Feedback mode: picking a part of the page, and the part picked ({el, target, quote, step_id, item_id}).
  picking: false,
  pick: null,
  // Fela's changes the page shows before the server confirms them (see `optimistic`).
  pending: new Map(),
  pendingCount: 0,
  // Per step: the last message Fela sent from its composer ({text, at, version}), shown as a
  // small mark until the agent rewrites the step.
  sent: new Map(readStored(SENT_KEY, [])),
  sendCount: 0,
};

// Storage is a per-browser convenience (drafts, the "new" marker); the page works without it.
function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private windows and blocked storage: drafts then live only in this tab.
  }
}

function saveDrafts() {
  writeStored(DRAFTS_KEY, [...ui.drafts].filter(([, text]) => text));
}

// After a send, clear the draft only if Fela has not typed more since: what
// they added while the request ran stays in the box. The redraw after the
// action then shows the box empty or with their addition.
function clearDraft(key, sent) {
  if (ui.drafts.get(key) !== sent) return;
  ui.drafts.delete(key);
  ui.choices.delete(key);
  saveDrafts();
}

// A send that the server refused puts its words back, ahead of anything Fela typed since.
function restoreDraft(key, sent) {
  const now = (ui.drafts.get(key) || "").trim();
  ui.drafts.set(key, now ? `${sent.trim()}\n\n${now}` : sent);
  saveDrafts();
}

function saveSent() {
  writeStored(SENT_KEY, [...ui.sent]);
}

// DOM

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "class") el.className = value;
    else if (name === "text") el.textContent = value;
    else if (name === "html") el.innerHTML = value;
    else if (name === "value") el.value = value;
    else if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// Icons: strokes on a 16 px grid in the text colour, drawn inline (no icon font).
const ICONS = {
  check: "M3.5 8.5l3 3 6-7",
  x: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  clock: "M8 4.5V8l2.5 1.5M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z",
  pin: "M10 2.5l3.5 3.5M11.75 4.25L8.5 7.5l-3-.5-1 1 4.5 4.5 1-1-.5-3 3.25-3.25M6.25 9.75L2.5 13.5",
  up: "M8 13V3.5M4 7.5l4-4 4 4",
  down: "M8 3v9.5M4 8.5l4 4 4-4",
  raise: "M4 10l4-4 4 4",
  lower: "M4 6l4 4 4-4",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  send: "M14 2L7.2 8.8M14 2l-4.3 12-2.5-5.2L2 6.3z",
  handoff: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4",
  feedback: "M3 3h10a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7.5L4.5 14v-2.5H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
  copy: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
  back: "M6 3.5L2.5 7 6 10.5M2.5 7h7a4 4 0 0 1 0 8H8",
  archive: "M2 3h12v3H2zM3 6v7h10V6M6.5 8.5h3",
  retry: "M13.5 8a5.5 5.5 0 1 1-1.7-4M13.5 2v3h-3",
  plus: "M8 3v10M3 8h10",
  reply: "M6.5 4L3 7.5 6.5 11M3 7.5h6a4 4 0 0 1 4 4V13",
  shield: "M8 1.8l5 2v4.2c0 3-2.2 5.2-5 6.2-2.8-1-5-3.2-5-6.2V3.8zM5.8 8l1.6 1.6 2.9-3.2",
  ban: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM3.8 3.8l8.4 8.4",
  alert: "M8 2.2l6.2 11.3H1.8zM8 6.5v3M8 11.5v.01",
  chat: "M3 3h10a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7.5L4.5 14v-2.5H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM5.5 7.25h.01M8 7.25h.01M10.5 7.25h.01",
  layers: "M8 2l6 3.2-6 3.2-6-3.2zM2 8.3l6 3.2 6-3.2M2 11.3l6 3.2 6-3.2",
  target: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z",
  chevron: "M4.5 6.5L8 10l3.5-3.5",
  wider: "M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5L9.5 6.5M2.5 13.5l4-4",
};
const SVG_NS = "http://www.w3.org/2000/svg";

function icon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `icon icon-${name}`);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

// A button that shows only an icon: its words are the tooltip and what a screen reader says.
function iconButton(name, words, props) {
  return h("button", { ...props, class: `${props.class} icon-only`, type: "button", title: words, "aria-label": words.split("\n")[0] }, icon(name));
}

function fill(id, ...nodes) {
  document.getElementById(id).replaceChildren(...nodes.flat(Infinity).filter(Boolean));
}

function disclosure(key, cls, summary, body, openByDefault) {
  const el = h("details", { class: cls });
  el.open = ui.open.has(key) || (openByDefault && !ui.closed.has(key));
  el.addEventListener("toggle", () => {
    if (el.open) { ui.open.add(key); ui.closed.delete(key); } else { ui.open.delete(key); ui.closed.add(key); }
  });
  el.append(h("summary", {}, summary), ...[body].flat(Infinity).filter(Boolean));
  return el;
}

function sectionHead(title, ...rest) {
  return h("div", { class: "section-head" }, h("h2", { text: title }), rest);
}

// Time

function ago(iso) {
  if (!iso) return "";
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function span(minutes) {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} d`;
}

function clock(iso) {
  return iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

function when(date) {
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay ? time : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

function isoUtc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function snoozeTimes() {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  tomorrow.setHours(8, 0, 0, 0);
  // On a Sunday tomorrow is Monday, so "Next Monday" is the one after.
  const monday = new Date(now);
  monday.setDate(now.getDate() + (now.getDay() === 0 ? 8 : (8 - now.getDay()) % 7 || 7));
  monday.setHours(8, 0, 0, 0);
  return [
    ["1 hour", new Date(now.getTime() + 3600e3)],
    ["4 hours", new Date(now.getTime() + 4 * 3600e3)],
    ["Tomorrow morning", tomorrow],
    ["Next Monday", monday],
  ];
}

// API

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  if (response.status === 401) {
    location.href = "/auth/google";
    throw new Error("Signed out");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || `Cockpit answered ${response.status}`);
  return data;
}

async function refresh() {
  if (ui.refreshing) { ui.refreshAgain = true; return; }
  ui.refreshing = true;
  try {
    const asked = performance.now();
    const state = await api("GET", "/api/state");
    // A state asked for after the server confirmed a change already shows it.
    for (const [key, change] of ui.pending) if (change.confirmed !== null && change.confirmed < asked) ui.pending.delete(key);
    const { now, ...rest } = state;
    const fingerprint = JSON.stringify(rest);
    const changed = fingerprint !== ui.fingerprint;
    ui.state = state;
    ui.fingerprint = fingerprint;
    ui.lastOk = new Date();
    ui.error = "";
    forgetSentMarks(state);
    if (changed || Date.now() - ui.renderedAt > RERENDER_MS || ui.pendingRender || ui.actionRender) safeRender();
    else renderStatus();
  } catch (error) {
    ui.error = error.message;
    renderStatus();
    if (ui.state) renderBanner(ui.state);
  } finally {
    ui.refreshing = false;
    if (ui.refreshAgain) { ui.refreshAgain = false; refresh(); }
  }
}

async function run(key, work, success) {
  if (ui.busy.has(key)) return;
  ui.busy.add(key);
  try {
    await work();
    if (success) success();
  } catch (error) {
    toast(error.message, true);
  } finally {
    ui.busy.delete(key);
    ui.actionRender = true;
    await refresh();
  }
}

// Optimistic changes: each of Fela's clicks shows its effect at once. `apply` turns
// a state into the state with the change; the page draws the server's state with
// every pending change applied. A change stays until the server confirmed it and a
// state asked for after that arrived. If the server refuses, the change leaves at
// once, `undo` puts back what else it changed (or is null), and the error goes on.
async function optimistic(apply, work, undo) {
  const key = ++ui.pendingCount;
  const change = { apply, confirmed: null };
  ui.pending.set(key, change);
  render(false);
  try {
    const answer = await work();
    change.confirmed = performance.now();
    return answer;
  } catch (error) {
    ui.pending.delete(key);
    if (undo) undo();
    render(false);
    throw error;
  }
}

// The state as drawn: the server's, with Fela's pending changes on top.
function drawn(state) {
  let shown = state;
  for (const change of ui.pending.values()) shown = change.apply(shown);
  return shown;
}

const STEP_LISTS = ["queue", "ready_next", "snoozed", "with_agents"];

// Counts the header shows that follow from the lists.
function recount(state) {
  return {
    ...state,
    counts: { ...state.counts, waiting_on_fela: state.queue.length, ready_next: state.ready_next.length, with_agents: state.with_agents.length },
  };
}

function withoutStep(state, id) {
  const shown = { ...state };
  for (const name of STEP_LISTS) shown[name] = state[name].filter((step) => step.id !== id);
  return recount(shown);
}

// The server's queue order (rank.order): pinned steps by pin, then the rest by rank.
function ranked(queue) {
  const pinned = queue.filter((step) => step.pin !== null).sort((a, b) => a.pin - b.pin)
    .map((step, index) => ({ ...step, pin_position: index + 1 }));
  const rest = queue.filter((step) => step.pin === null)
    .sort((a, b) => b.rank - a.rank || a.created_at.localeCompare(b.created_at));
  return [...pinned, ...rest];
}

// The state with the step, changed by `fields`, back in the queue or ready next.
function withStep(state, step, fields) {
  const changed = { ...step, ...fields };
  const shown = withoutStep(state, step.id);
  if (changed.queued_at || changed.pin !== null) shown.queue = ranked([...shown.queue, changed]);
  else shown.ready_next = [...shown.ready_next, changed].sort((a, b) => b.rank - a.rank);
  return recount(shown);
}

function nudgedStep(step, direction) {
  const nudge = Math.max(-NUDGE_LIMIT, Math.min(NUDGE_LIMIT, step.nudge + direction * NUDGE_STEP));
  return { nudge, rank: step.rank + nudge - step.nudge, rank_parts: { ...step.rank_parts, nudge } };
}

// Swaps the step's pin with the pinned step above or below it (store._move).
function movedPin(state, step, direction) {
  const pinned = state.queue.filter((other) => other.pin !== null);
  const index = pinned.findIndex((other) => other.id === step.id);
  const neighbour = pinned[index + (direction === "up" ? -1 : 1)];
  if (index < 0 || !neighbour) return state;
  const pins = new Map([[step.id, neighbour.pin], [neighbour.id, step.pin]]);
  return { ...state, queue: ranked(state.queue.map((other) => pins.has(other.id) ? { ...other, pin: pins.get(other.id) } : other)) };
}

// What each action looks like on the page before the server answers.
function applyAction(state, step, action, body) {
  const current = STEP_LISTS.flatMap((name) => state[name]).find((other) => other.id === step.id) || step;
  if (action === "done" || action === "dismiss") return withoutStep(state, step.id);
  if (action === "snooze" && body.until !== null) return withoutStep(state, step.id);
  if (action === "snooze") return withStep(state, current, { snoozed_until: null });
  if (action === "reopen") {
    // The closed list has only the step's title and ask; its full row comes with the next state.
    const shown = current.item ? withStep(state, current, { status: "open", pin: null }) : state;
    return { ...shown, closed_recently: { ...state.closed_recently, steps: state.closed_recently.steps.filter((other) => other.id !== step.id) } };
  }
  if (action === "return") return withStep(state, current, { handoff: null, handoff_message_id: null, queued_at: null, pin: null });
  if (action === "pin") {
    const top = Math.max(0, ...state.queue.map((other) => other.pin || 0));
    return withStep(state, current, { pin: top + 1, queued_at: current.queued_at || new Date().toISOString() });
  }
  if (action === "unpin") return withStep(state, current, { pin: null, pin_position: null });
  if (action === "raise") return withStep(state, current, nudgedStep(current, 1));
  if (action === "lower") return withStep(state, current, nudgedStep(current, -1));
  if (action === "move") return movedPin(state, current, body.direction);
  return state;
}

// What each of Fela's step actions says afterwards, and the action that undoes it.
// A move has no undo here: the ↑/↓ buttons sit right next to it.
const ACTION_TOASTS = {
  done: ["Done", (step) => act(step, "reopen")],
  dismiss: ["Dismissed", (step) => act(step, "reopen")],
  snooze: ["Snoozed", (step) => act(step, "snooze", { until: null })],
  pin: ["Pinned", (step) => act(step, "unpin")],
  unpin: ["Unpinned", (step) => act(step, "pin")],
  raise: ["Raised", (step) => act(step, "lower")],
  lower: ["Lowered", (step) => act(step, "raise")],
};

// Every step action shows at once: closing ones take the step off the page,
// the others move or mark it. If the server refuses, the step goes back where it was.
function act(step, action, body = {}) {
  const key = `act:${step.id}`;
  if (ui.busy.has(key)) return Promise.resolve();
  // The queue order as Fela sees it now, for when the change is undone.
  const order = ui.order;
  // An order action shows the order it makes, not the one Fela saw before.
  if (ORDER_ACTIONS.has(action)) ui.order = null;
  const acting = run(key, async () => {
    await optimistic((state) => applyAction(state, step, action, body),
      () => api("POST", `/api/steps/${step.id}/${action}`, body),
      () => { ui.order = order; });
  }, () => { if (ORDER_ACTIONS.has(action)) ui.order = null; });
  actToast(step, action, body, acting);
  return acting;
}

// Reopen, unsnooze and return only undo, so they say nothing. Undo waits for the action it undoes.
function actToast(step, action, body, acting) {
  if (!(action in ACTION_TOASTS) || (action === "snooze" && body.until === null)) return;
  const [verb, undo] = ACTION_TOASTS[action];
  toast(`${verb}: ${plainText(step.ask_html)}`, false, { label: "Undo", run: () => acting.then(() => undo(step)) });
}

// The words of the server's rendered Markdown, for places that show plain text.
function plainText(html) {
  return h("span", { html }).textContent;
}

// The state with the item changed: archived items leave with their steps;
// an unarchived one leaves the closed list and, when the page has its full row, comes back.
function withItem(state, item, fields) {
  if (fields.archived === true) {
    const shown = { ...state, items: state.items.filter((other) => other.id !== item.id) };
    for (const name of STEP_LISTS) shown[name] = state[name].filter((step) => step.item_id !== item.id);
    return recount(shown);
  }
  if (fields.archived === false) {
    const closed = { ...state.closed_recently, items: state.closed_recently.items.filter((other) => other.id !== item.id) };
    const items = "ball" in item ? [{ ...item, archived: false }, ...state.items.filter((other) => other.id !== item.id)] : state.items;
    return { ...state, items, closed_recently: closed };
  }
  const patch = (other) => (other.id === item.id ? { ...other, ...fields } : other);
  const shown = { ...state, items: state.items.map(patch) };
  for (const name of STEP_LISTS) shown[name] = state[name].map((step) => (step.item_id === item.id ? { ...step, item: patch(step.item) } : step));
  return shown;
}

// `message`: a toast to show at once ({text, undo}), or null. Its undo waits for the change.
function patchItem(item, fields, message) {
  const patching = run(`item:${item.id}:${++ui.sendCount}`, () => optimistic(
    (state) => withItem(state, item, fields),
    () => api("PATCH", `/api/items/${item.id}`, fields),
    null));
  if (message) toast(message.text, false, { label: message.undo.label, run: () => patching.then(message.undo.run) });
  return patching;
}

// The text of a box Fela sends from leaves it at once. Focus leaves with it, and the
// keys they go on typing do not reach the d/x/z shortcuts.
function takeDraft(key) {
  ui.drafts.delete(key);
  ui.choices.delete(key);
  saveDrafts();
  const el = document.activeElement;
  if (el && el.dataset && el.dataset.key === key) { el.blur(); ui.focusLost = true; }
}

// What the sent mark on a step remembers: it goes once an agent rewrites the step.
function stepVersion(step) {
  return step.prepared_at || step.created_at;
}

function forgetSentMarks(state) {
  const versions = new Map(STEP_LISTS.flatMap((name) => state[name]).map((step) => [step.id, stepVersion(step)]));
  let forgot = false;
  for (const [id, mark] of ui.sent) {
    if (versions.get(id) !== mark.version) { ui.sent.delete(id); forgot = true; }
  }
  if (forgot) saveSent();
}

function sentMark(step) {
  const mark = ui.sent.get(step.id);
  if (!mark || mark.version !== stepVersion(step)) return null;
  return h("span", { class: "sent-mark", title: `You sent ${clock(mark.at)}: ${clip(mark.text, 300)}`, "data-time": mark.at },
    icon("send"), clock(mark.at));
}

// Send: the box empties and closes at once, the message shows under Messages as
// sending, and the step (when it is from a step) gets a sent mark. If the server
// refuses, the words go back into the box and the toast says why.
// `context`: {item_id, step_id} or {}; `where`: {session_id} or {new_cwd}; `label`: the target's name.
function sendMessage(key, context, where, label, step) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write a message first", true); return null; }
  const at = new Date().toISOString();
  const local = {
    id: `local-${++ui.sendCount}`, author: "fela", text, state: "sending", created_at: at, detail: "",
    session_id: where.session_id || null, new_cwd: where.new_cwd || null, new_name: null,
  };
  const wasOpen = ui.expanded.has(key);
  // A refusal puts back the mark of the message sent before this one.
  const earlier = step ? ui.sent.get(step.id) : null;
  takeDraft(key);
  ui.expanded.delete(key);
  if (step) { ui.sent.set(step.id, { text, at, version: stepVersion(step) }); saveSent(); }
  toast(`Sending to ${label}`);
  return run(`${key}:${local.id}`, async () => {
    try {
      await optimistic((state) => ({ ...state, messages: [local, ...state.messages] }),
        () => api("POST", "/api/messages", { text, target: { ...context, ...where } }),
        () => {
          restoreDraft(key, sent);
          if (wasOpen) ui.expanded.add(key);
          if (step) {
            if (earlier) ui.sent.set(step.id, earlier);
            else ui.sent.delete(step.id);
            saveSent();
          }
        });
    } catch (error) {
      throw new Error(`Not sent to ${label}: ${error.message}`);
    }
  }, () => setTimeout(refresh, 2500));
}

function handedOff(state, step, handoff) {
  const shown = withoutStep(state, step.id);
  shown.with_agents = [...shown.with_agents, { ...step, pin: null, pin_position: null, queued_at: null, handoff }];
  return recount(shown);
}

// Hand off: like Send, and the step leaves Fela's queue at once for With agents,
// a copy of its ask flying there. If the server refuses, the step comes back.
function handOffStep(key, step, where, label) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write what the agent should do first", true); return null; }
  // The copy starts at the step, or at the box Fela wrote in when the step's top is off screen.
  const from = document.querySelector(`[data-step="${step.id}"]`);
  const box = document.querySelector(`textarea[data-key="${CSS.escape(key)}"]`);
  const stepRect = from ? from.getBoundingClientRect() : null;
  const fromRect = stepRect && stepRect.top < 0 && box ? box.getBoundingClientRect() : stepRect;
  const handoff = {
    session_id: where.session_id || null, new_cwd: where.new_cwd || null, text,
    state: "queued", detail: "", created_at: new Date().toISOString(),
  };
  const order = ui.order;
  takeDraft(key);
  const handing = run(`${key}:${++ui.sendCount}`, async () => {
    try {
      await optimistic((state) => handedOff(state, step, handoff),
        () => api("POST", `/api/steps/${step.id}/hand-off`, { text, ...where }),
        () => { ui.order = order; restoreDraft(key, sent); });
    } catch (error) {
      throw new Error(`Not handed off to ${label}: ${error.message}`);
    }
  }, () => setTimeout(refresh, 2500));
  toast(`Handed off to ${label}`, false, { label: "Take back", run: () => handing.then(() => act(step, "return")) });
  flyToAgents(step, fromRect);
  return handing;
}

// A copy of the step's ask flies from where the step was to its row under With
// agents, or to that group's heading when the group is closed; the count there bumps.
function flyToAgents(step, from) {
  const group = document.querySelector("#queue .with-agents");
  if (!group || !from || !from.width) return;
  const count = group.querySelector(".group-count");
  const bump = () => { if (count) count.animate([{ scale: "1" }, { scale: "1.4" }, { scale: "1" }], { duration: 320, easing: "ease-out" }); };
  if (REDUCED.matches) { bump(); return; }
  const row = group.querySelector(`li[data-step="${step.id}"]`);
  const target = row && row.getBoundingClientRect().height ? row : group.querySelector(":scope > summary");
  const to = target.getBoundingClientRect();
  const ghost = h("div", { class: "flight", "aria-hidden": "true" }, icon("handoff"), h("span", { text: plainText(step.ask_html) }));
  document.body.append(ghost);
  const startX = from.left + Math.min(24, from.width / 4);
  const startY = from.top + Math.min(20, from.height / 4);
  ghost.style.left = `${startX}px`;
  ghost.style.top = `${startY}px`;
  ghost.style.maxWidth = `${Math.max(160, Math.min(360, from.width - 48))}px`;
  // A target below the screen: the copy flies to the screen's bottom edge, the way to it.
  const endY = Math.min(Math.max(to.top, 8), window.innerHeight - 48);
  const flight = ghost.animate([
    { translate: "0 0", scale: "1", opacity: 0 },
    { translate: "0 0", scale: "1", opacity: 1, offset: 0.12 },
    { translate: `${to.left - startX}px ${endY - startY}px`, scale: ".85", opacity: 0.9, offset: 0.88 },
    { translate: `${to.left - startX}px ${endY - startY}px`, scale: ".8", opacity: 0 },
  ], { duration: FLIGHT_MS, easing: "cubic-bezier(0.65, 0, 0.35, 1)" });
  flight.finished.catch(() => {}).then(() => { ghost.remove(); bump(); });
}

// Feedback leaves its box at once; if the server refuses, the words go back and
// `reopen` (or null) shows the box again.
function sendFeedback(key, body, reopen) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write the feedback first", true); return null; }
  takeDraft(key);
  ui.expanded.delete(key);
  render(false);
  toast("Feedback saved; a sweep reads it within minutes");
  return run(`${key}:${++ui.sendCount}`, async () => {
    try {
      await api("POST", "/api/feedback", { text, ...body });
    } catch (error) {
      restoreDraft(key, sent);
      if (reopen) reopen();
      throw new Error(`Feedback not saved: ${error.message}`);
    }
  });
}

// Feedback mode (FEEDBACK-3): Fela points at any part of the board and says
// what should change. The feedback names where it was (`page:<section>/step N`)
// and quotes what the part said, so the reader knows what Fela meant after the
// page changes. The pick box sits outside the redrawn sections, so a poll never
// replaces what they are typing.

// What a pick lands on: the nearest of these around the element under the pointer.
const PICKABLE = "button, a, summary, .chip, .count, .rank, .row-age, h2, p, li, .hint, .row, .card, .side-row, .draft, details, section, .counts, .sweep-status";
const PICK_KEY = "fb:pick";
let hovered = null;

function markHover(el) {
  if (hovered) hovered.classList.remove("pick-hover");
  hovered = el;
  if (el) el.classList.add("pick-hover");
}

function startPicking() {
  ui.picking = true;
  document.body.classList.add("picking");
  document.getElementById("feedback-mode").classList.add("on");
  const bar = document.getElementById("pick-bar");
  bar.replaceChildren(
    icon("target"),
    h("span", { text: `${TOUCH.matches ? "Tap" : "Click"} the part your feedback is about` }),
    h("button", { class: "button small ghost", type: "button", onclick: stopPicking }, TOUCH.matches ? "Stop" : "Stop (Esc)"));
  bar.hidden = false;
}

function stopPicking() {
  ui.picking = false;
  document.body.classList.remove("picking");
  document.getElementById("feedback-mode").classList.remove("on");
  document.getElementById("pick-bar").hidden = true;
  markHover(null);
}

function pickTarget(el) {
  const area = el.closest("[id]");
  const step = el.closest("[data-step]");
  const item = el.closest("[data-item]");
  const session = el.closest("[data-session]");
  const parts = [area ? area.id : "page"];
  if (step) parts.push(`step ${step.dataset.step}`);
  else if (item) parts.push(`item ${item.dataset.item}`);
  if (session) parts.push(`session ${session.dataset.session}`);
  const kind = [...el.classList].find((name) => !name.startsWith("pick-")) || el.tagName.toLowerCase();
  if (![area, step, item, session].includes(el)) parts.push(kind);
  const text = el.innerText || el.getAttribute("aria-label") || el.title || el.dataset.tip || "";
  return {
    el,
    target: `page:${parts.join("/")}`,
    quote: clip(text.replace(/\s+/g, " ").trim(), 2000),
    step_id: step ? Number(step.dataset.step) : null,
    item_id: !step && item ? Number(item.dataset.item) : null,
  };
}

function choosePick(el) {
  if (ui.pick) ui.pick.el.classList.remove("pick-chosen");
  ui.pick = pickTarget(el);
  el.classList.add("pick-chosen");
  stopPicking();
  renderPick();
  document.querySelector(`[data-key="${PICK_KEY}"]`).focus();
}

// Wider: the part around the picked one, while the page still shows it.
function widen() {
  const el = ui.pick.el;
  const wider = el.isConnected && el.parentElement && el.parentElement.closest(PICKABLE);
  if (wider) { choosePick(wider); return; }
  toast("The page redrew since you picked; pick the part again", true);
  startPicking();
}

// The draft stays when the box closes, so a comment survives picking another part.
function closePick() {
  if (ui.pick) ui.pick.el.classList.remove("pick-chosen");
  ui.pick = null;
  renderPick();
}

// The box closes at once; if the server refuses, it opens again with the words and the part.
function sendPick() {
  const pick = ui.pick;
  const { target, quote, step_id, item_id } = pick;
  const sending = sendFeedback(PICK_KEY, { target, quote, step_id, item_id }, () => { ui.pick = pick; renderPick(); });
  if (sending) closePick();
}

function renderPick() {
  const box = document.getElementById("pick-box");
  const pick = ui.pick;
  if (!pick) { box.hidden = true; box.replaceChildren(); return; }
  const area = draftArea(PICK_KEY, "What should change here?", 3, "");
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendPick(); }
  });
  box.replaceChildren(
    h("div", { class: "pick-head" }, h("strong", { text: "Feedback on" }), h("span", { class: "meta", text: pick.target.replace(/^page:/, "") })),
    pick.quote
      ? h("blockquote", { class: "pick-quote", text: clip(pick.quote, 300) })
      : h("p", { class: "hint", text: "This part has no text." }),
    area,
    h("div", { class: "actions" },
      h("button", { class: "button", type: "button", title: `Send the feedback${keyHint(" (Ctrl+Enter)")}`, onclick: sendPick }, icon("send"), "Send"),
      h("button", { class: "button ghost", type: "button", title: "Wider: comment on the part around this one", onclick: widen },
        icon("wider"), h("span", { class: "label", text: "Wider" })),
      h("button", { class: "button ghost", type: "button", title: "Pick another part of the page", onclick: startPicking },
        icon("target"), h("span", { class: "label", text: "Pick again" })),
      iconButton("x", "Close; the draft stays", { class: "button ghost close", onclick: closePick })));
  box.hidden = false;
}

function fullSweep() {
  const started = run("update", () => api("POST", "/api/sweeps/run"), () => toast("Started a full sweep"));
  if (ui.state) renderSweep(ui.state);
  return started;
}

function update() {
  const started = run("update", () => api("POST", "/api/update"), () => {
    toast(ui.state && ui.state.queue.length ? "Checking the top of your queue" : "Your queue is empty: started a full sweep");
  });
  if (ui.state) renderSweep(ui.state);
  return started;
}

// Toast

function toast(text, fail = false, action = null) {
  const el = document.getElementById("toast");
  el.replaceChildren(h("span", { text }));
  if (action) el.append(h("button", { type: "button", onclick: () => { hideToast(); action.run(); } }, action.label));
  el.className = fail ? "toast fail" : "toast";
  el.hidden = false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(hideToast, TOAST_MS);
}

function hideToast() {
  document.getElementById("toast").hidden = true;
}

// Pieces

function sessionMap(state) {
  return new Map(state.sessions.map((session) => [session.session_id, session]));
}

function sessionLabel(session, sessionId) {
  return (session && session.name) || (sessionId ? sessionId.slice(0, 8) : "session");
}

function actorWords(actor) {
  if (actor === "fela") return "you";
  return (actor || "").replace(/^agent:/, "");
}

function isNew(step) {
  return Boolean(ui.seenBefore) && (step.queued_at || step.created_at) > ui.seenBefore;
}

function stageChip(stage) {
  return stage ? h("span", { class: `chip stage stage-${stage}`, text: STAGE_LABELS[stage] || stage }) : null;
}

function goalChip(item, state) {
  if (item.goal_id === null) return null;
  const thisWeek = state.goals.this_week.goals.find((goal) => goal.id === item.goal_id);
  if (thisWeek) return h("span", { class: "chip goal", title: thisWeek.text, text: `★ ${clip(thisWeek.text, 36)}` });
  const lastWeek = state.goals.last_week.goals.find((goal) => goal.id === item.goal_id);
  if (lastWeek) return h("span", { class: "chip goal", title: lastWeek.text, text: `Last week: ${clip(lastWeek.text, 30)}` });
  return null;
}

function blocksChip(item) {
  return item.blocks ? h("span", { class: "chip blocks", title: item.blocks, text: `Blocks ${clip(item.blocks, 40)}` }) : null;
}

function waitingChips(item, sessions) {
  return item.waiting_on.map((entry) => {
    const who = entry.kind === "agent" ? sessionLabel(sessions.get(entry.who), entry.who) : entry.who;
    return h("span", { class: "chip", text: `Waiting on ${who}` });
  });
}

function clip(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

// A keyboard hint for a placeholder or label; touch screens have no keyboard to hint at.
function keyHint(text) {
  return TOUCH.matches ? "" : text;
}

// The parts of a line with a "·" between each two.
function dotted(parts) {
  return parts.filter(Boolean).flatMap((part, index) => index ? [h("span", { class: "sep", text: "·" }), part] : [part]);
}

// Markdown links as their words, for one-line previews.
function linkWords(text) {
  return text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1");
}

function stateDot(state, title) {
  return h("span", { class: `dot ${state || "unknown"}`, title: title || state || "unknown" });
}

function linkList(links) {
  if (!links.length) return null;
  return h("div", { class: "links" }, links.map((link) => h("a", { href: link.url, target: "_blank", rel: "noopener noreferrer", text: `${link.label} ↗` })));
}

function draftArea(key, placeholder, rows, initial) {
  const el = h("textarea", { rows, placeholder, "data-key": key });
  el.value = ui.drafts.has(key) ? ui.drafts.get(key) : initial;
  el.addEventListener("input", () => {
    ui.drafts.set(key, el.value);
    saveDrafts();
  });
  return el;
}

function reasonChips(step) {
  const chips = [];
  if (isNew(step)) chips.push(h("span", { class: "chip new", text: "new" }));
  for (const reason of step.reasons) chips.push(h("span", { class: "chip", text: reason }));
  // The step's context line already shows the goal chip with the goal's text.
  // Priority chips are plain; the outlined ones say what Fela or others did lately.
  for (const chip of step.rank_chips) {
    if (chip.endsWith("week's goal")) continue;
    const cls = chip === "high priority" ? "chip priority" : chip === "low priority" ? "chip" : "chip live";
    chips.push(h("span", { class: cls, text: chip }));
  }
  if (step.nudge) {
    chips.push(h("span", { class: "chip", title: `You ${step.nudge > 0 ? "raised" : "lowered"} this step: rank ${signed(step.nudge)}` },
      icon(step.nudge > 0 ? "raise" : "lower"), signed(step.nudge)));
  }
  return chips;
}

function signed(value) {
  return `${value > 0 ? "+" : ""}${value}`;
}

function rankTitle(step) {
  const parts = step.rank_parts;
  const words = [`sweep score ${parts.score}`];
  if (parts.nudge) words.push(`your nudge ${signed(parts.nudge)}`);
  if (parts.item) words.push(`item priority and goal ${signed(parts.item)}`);
  if (parts.live) words.push(`recent activity ${signed(parts.live)}`);
  return `Rank ${step.rank}: ${words.join(", ")}`;
}

function pinLabel(step) {
  return step.pin_position === null ? "Pinned" : `Pinned #${step.pin_position}`;
}

function menu(key, label, entries) {
  const el = h("details", { class: "menu" });
  el.open = ui.open.has(key);
  el.addEventListener("toggle", () => { if (el.open) ui.open.add(key); else ui.open.delete(key); });
  el.append(
    h("summary", { class: "button" }, label),
    h("div", { class: "menu-list" }, entries.map(([text, hint, onclick]) => h("button", {
      type: "button",
      onclick: () => { ui.open.delete(key); el.open = false; onclick(); },
    }, h("span", { class: "menu-label" }, text), hint && h("span", { class: "when", text: hint })))),
  );
  return el;
}

// "unknown": the session is not in `claude agents`, so a resume would fail.
function sessionOption(session) {
  const status = session.alive ? "live"
    : session.state === "unknown" ? "not found on this machine"
    : `${session.state}, Cockpit resumes it`;
  return `${sessionLabel(session, session.session_id)} · ${status}`;
}

// A new session for an item starts in the checkout named after its project, else the first one (~/dev/keeper).
function defaultCheckout(project, checkouts) {
  return checkouts.find((checkout) => project && checkout.split("/").pop() === project) || checkouts[0];
}

// The composer: one text box, the target shown and changeable. Option values
// name the target itself ("session:<id>", "new:<checkout>"), and typing binds
// the draft to the target shown, so a redraw that changes the default target
// keeps an unsent draft addressed where Fela wrote it.
// `session`: the default target ({session_id, name, state, alive}) or null.
// `context`: {item_id, step_id} sent with the message ({} for a bare session).
// `project`: picks the checkout for a new session (null: the first checkout).
// `handOff`: the step this composer answers (a Hand off button hands it to the agent,
// and Send marks it as sent), or null.
// Empty and not in use, the composer is one line; the target and buttons show once Fela writes.
function composer(key, { session, context, project, handOff }) {
  const state = ui.state;
  // Each option: its value, its label, and the target's name for the placeholder and the toast.
  const options = [];
  if (session) options.push([`session:${session.session_id}`, sessionOption(session), sessionLabel(session, session.session_id)]);
  const stored = ui.choices.get(key);
  if (stored && stored.startsWith("session:") && ui.drafts.get(key) && !options.some(([value]) => value === stored)) {
    const sessionId = stored.slice("session:".length);
    const known = sessionMap(state).get(sessionId);
    options.push([stored, `${known ? sessionOption(known) : sessionLabel(null, sessionId)} · where you started this draft`, sessionLabel(known, sessionId)]);
  }
  for (const checkout of state.checkouts) {
    const name = checkout.split("/").pop();
    options.push([`new:${checkout}`, `New session in ${name}`, `a new session in ${name}`]);
  }
  if (!options.length) return h("p", { class: "note", text: "No session to write to and no checkout to start one in." });
  const fallback = session ? `session:${session.session_id}` : `new:${defaultCheckout(project, state.checkouts)}`;
  const choice = options.some(([value]) => value === stored) ? stored : fallback;
  const select = h("select", { "data-key": `${key}:to`, title: "Who gets the message", onchange: () => ui.choices.set(key, select.value) },
    options.map(([value, label, name]) => h("option", { value, selected: value === choice, "data-name": name }, label)));
  const name = () => select.selectedOptions[0].dataset.name;
  const area = draftArea(key, `Write to ${name()}…`, 1, "");
  const box = h("div", { class: `composer${area.value.trim() ? " filled" : ""}` });
  select.addEventListener("change", () => { area.placeholder = `Write to ${name()}…`; });
  area.addEventListener("input", () => {
    ui.choices.set(key, select.value);
    box.classList.toggle("filled", Boolean(area.value.trim()));
  });
  const where = () => {
    const picked = select.value;
    return picked.startsWith("session:")
      ? { session_id: picked.slice("session:".length) }
      : { new_cwd: picked.slice("new:".length) };
  };
  const send = () => sendMessage(key, context, where(), name(), handOff);
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
  });
  const arrives = "It arrives as “Message from Fela via Cockpit”.";
  box.append(
    h("div", { class: "composer-target" }, h("span", { text: "To" }), session && stateDot(session.alive ? "working" : session.state), select),
    area,
    h("div", { class: "composer-foot" },
      handOff && h("button", {
        class: "button", type: "button",
        title: "Hand off: the session gets the message, and the step leaves your queue until the agent gives it back. It then shows under With agents.",
        onclick: () => handOffStep(key, handOff, where(), name()),
      }, icon("handoff"), "Hand off"),
      h("button", {
        class: "button", type: "button",
        title: `${handOff ? "Send: the session gets the message, and the step stays in your queue." : "The session gets the message."}${keyHint(" (Ctrl+Enter)")}\n${arrives}`,
        onclick: send,
      }, icon("send"), "Send")));
  return box;
}

function feedbackBox(key, body, placeholder) {
  const area = draftArea(key, placeholder, 2, "");
  const send = () => sendFeedback(key, body, () => ui.expanded.add(key));
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
  });
  return h("div", { class: "feedback-box composer filled" },
    area,
    h("div", { class: "composer-foot" },
      h("button", { class: "button ghost", type: "button", onclick: () => toggle(key) }, "Cancel"),
      h("button", { class: "button", type: "button", title: `A sweep reads it within minutes${keyHint(" (Ctrl+Enter)")}`, onclick: send },
        icon("send"), "Send")));
}

// Step card, used for Next up and for an expanded queue row.

function stepBody(step, state, isNext) {
  const item = step.item;
  const key = `step:${step.id}`;
  const feedbackKey = `fb:step:${step.id}`;
  const pinned = step.pin !== null;
  const replyKey = `msg:step:${step.id}`;
  const draft = step.draft
    ? h("div", { class: "draft" },
        h("div", { class: "draft-head" }, h("span", { text: "Draft" }),
          iconButton("copy", "Copy the draft", { class: "button small ghost", onclick: () => copy(step.draft) })),
        h("div", { class: "prose", html: step.draft_html }))
    : null;
  const tags = [
    stageChip(item.stage),
    goalChip(item, state),
    blocksChip(item),
    pinned && h("span", { class: "chip pin", title: pinLabel(step) }, icon("pin"), step.pin_position === null ? null : String(step.pin_position)),
  ].filter(Boolean);
  const feedbackOpen = ui.expanded.has(feedbackKey);
  const feedbackWords = feedbackOpen ? "Close the feedback box" : "Feedback on steps like this one";
  // Phones keep one row: Done, Dismiss, Snooze and a More sheet with the rest.
  let more;
  if (PHONE.matches) {
    more = menu(`menu:more:${step.id}`, icon("more"), [
      ...(pinned
        ? [
            [[icon("pin"), "Unpin"], "back to ranked order", () => act(step, "unpin")],
            [[icon("up"), "Move up"], "among pinned", () => act(step, "move", { direction: "up" })],
            [[icon("down"), "Move down"], "among pinned", () => act(step, "move", { direction: "down" })],
          ]
        : [[[icon("pin"), "Pin"], "keep it at the top", () => act(step, "pin")]]),
      step.nudge < NUDGE_LIMIT && [[icon("raise"), "Raise"], "rank it higher", () => act(step, "raise")],
      step.nudge > -NUDGE_LIMIT && [[icon("lower"), "Lower"], "rank it lower", () => act(step, "lower")],
      [[icon("feedback"), feedbackOpen ? "Close feedback" : "Feedback"], "on steps like this", () => toggle(feedbackKey)],
    ].filter(Boolean));
    labelSummary(more, "More", true);
  } else {
    more = [
      pinned
        ? [
            iconButton("pin", "Unpin: back to ranked order", { class: "button on", onclick: () => act(step, "unpin") }),
            iconButton("up", "Move up among pinned", { class: "button ghost", onclick: () => act(step, "move", { direction: "up" }) }),
            iconButton("down", "Move down among pinned", { class: "button ghost", onclick: () => act(step, "move", { direction: "down" }) }),
          ]
        : iconButton("pin", "Pin: keep this at the top", { class: "button ghost", onclick: () => act(step, "pin") }),
      iconButton("raise", `Raise: rank this step higher (+${NUDGE_STEP})`, { class: "button ghost", disabled: step.nudge >= NUDGE_LIMIT, onclick: () => act(step, "raise") }),
      iconButton("lower", `Lower: rank this step lower (−${NUDGE_STEP})`, { class: "button ghost", disabled: step.nudge <= -NUDGE_LIMIT, onclick: () => act(step, "lower") }),
      h("span", { class: "spacer" }),
      iconButton("feedback", feedbackWords, { class: `button ghost${feedbackOpen ? " on" : ""}`, onclick: () => toggle(feedbackKey) }),
    ];
  }
  const snooze = menu(`menu:snooze:${step.id}`, [icon("clock"), h("span", { class: "label", text: "Snooze" }), icon("chevron")],
    snoozeTimes().map(([label, date]) => [label, when(date), () => act(step, "snooze", { until: isoUtc(date) })]));
  labelSummary(snooze, isNext ? "Snooze until… (z: 1 hour)" : "Snooze until…", false);
  const prepared = step.prepared_by && h("span", {}, `Prepared by ${actorWords(step.prepared_by)} `,
    h("span", { "data-time": step.prepared_at, text: ago(step.prepared_at) }));
  // An expanded row's head already shows its rank.
  const rank = isNext && h("span", { title: rankTitle(step), text: `rank ${Math.round(step.rank)}` });
  // An expanded queue row already shows the ask and the item title in its head.
  return [
    // The words flow as one text, so a dot wraps with them; the tag chips stand apart by their shape.
    h("div", { class: "step-context" },
      h("span", { class: "context-words" }, dotted([
        isNext && h("span", { class: "item-title", text: item.title }),
        item.project && h("span", { text: item.project }),
      ])),
      tags.length > 0 && h("span", { class: "context-tags" }, tags),
      h("span", { class: "context-marks" }, sentMark(step), isNext && isTop(step, state) && checkedMark(step, state))),
    isNext && h("h1", { class: "ask", html: step.ask_html }),
    step.why && h("p", { class: "why", text: step.why }),
    h("div", { class: "chips" }, reasonChips(step)),
    step.body_html && h("div", { class: "prose body", html: step.body_html }),
    step.details.length > 0 && h("div", { class: "details" }, step.details.map((detail, index) =>
      disclosure(`${key}:detail:${index}`, "more", detail.title, h("div", { class: "prose", html: detail.body_html }), false))),
    draft,
    linkList(item.links),
    h("div", { class: "actions" },
      h("button", { class: "button primary", type: "button", title: isNext ? "Done (d)" : "Done", onclick: () => act(step, "done") },
        icon("check"), h("span", { class: "label", text: "Done" })),
      h("button", { class: "button", type: "button", title: isNext ? "Dismiss: not needed (x)" : "Dismiss: not needed", onclick: () => act(step, "dismiss") },
        icon("x"), h("span", { class: "label", text: "Dismiss" })),
      snooze,
      more),
    feedbackOpen && feedbackBox(feedbackKey, { step_id: step.id, target: "", quote: "" }, "What should Cockpit do differently with steps like this one?"),
    composer(replyKey, {
      session: step.target,
      context: { item_id: item.id, step_id: step.id },
      project: item.project,
      handOff: step,
    }),
    (prepared || rank) && h("div", { class: "meta" }, dotted([prepared, rank])),
  ];
}

// The words a menu's summary stands for: its tooltip and what a screen reader says.
// `iconOnly`: the summary shows only an icon, so it gets the square button shape.
function labelSummary(menuEl, words, iconOnly) {
  const summary = menuEl.querySelector("summary");
  summary.title = words;
  summary.setAttribute("aria-label", words.split(" (")[0]);
  if (iconOnly) summary.classList.add("icon-only");
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Draft copied");
  } catch {
    toast("The browser blocked copying", true);
  }
}

// Sections

function displayedQueue(queue) {
  const byId = new Map(queue.map((step) => [step.id, step]));
  const serverOrder = queue.map((step) => step.id);
  const kept = (ui.order || serverOrder).filter((id) => byId.has(id));
  const added = serverOrder.filter((id) => !kept.includes(id));
  ui.order = kept.concat(added);
  ui.orderChanged = ui.order.join() !== serverOrder.join();
  return ui.order.map((id) => byId.get(id));
}

// The header counts what needs Fela or is running now; the rest is in All work's groups.
// Asks and failures keep a short word; the quiet counts are an icon and a number, their words in the tooltip.
function renderCounts(state) {
  const counts = state.counts;
  const oldest = state.oldest_waiting_minutes;
  const you = h("span", {
    class: counts.waiting_on_fela ? "count you" : "count you none",
    title: `${counts.waiting_on_fela} step${counts.waiting_on_fela === 1 ? "" : "s"} waiting for you${oldest !== null ? `; the oldest for ${span(oldest)}` : ""}`,
  }, h("b", { text: counts.waiting_on_fela }), " for you",
    oldest !== null && h("span", { class: "oldest" }, icon("clock"), span(oldest)));
  const chips = [you];
  // `words`: the short word after the number, or null for an icon and number alone.
  const add = (value, mark, words, cls, target, tip) => {
    if (!value) return;
    const onclick = () => document.getElementById(target).scrollIntoView({ behavior: "smooth" });
    chips.push(h("span", { class: `count ${cls}`, title: tip, onclick },
      mark === "working" ? h("span", { class: "dot working" }) : icon(mark), h("b", { text: value }), words && ` ${words}`));
  };
  const plural = (value, one, many) => `${value} ${value === 1 ? one : many}`;
  // A dialog waiting for Fela's yes is an ask (amber); a call auto mode blocked is a failure (red).
  const asked = state.permission_requests.filter((request) => request.kind === "asked").length;
  const denied = counts.blocked - asked;
  // Asks and failures first: when the header runs out of room, the quiet counts at the end are the ones cut.
  add(asked, "shield", "to allow", "allow", "blocked", `${plural(asked, "tool call waits", "tool calls wait")} for your permission`);
  add(denied, "ban", "blocked", "fail", "blocked", `${plural(denied, "tool call", "tool calls")} auto mode blocked`);
  add(counts.failed_messages, "alert", "failed", "fail", "messages", `${plural(counts.failed_messages, "message", "messages")} from Cockpit did not arrive`);
  add(counts.sessions_waiting, "chat", null, "minor", "waiting", `${plural(counts.sessions_waiting, "session waits", "sessions wait")} for an answer, not prepared as steps yet`);
  add(counts.ready_next, "layers", null, "minor", "queue", `${plural(counts.ready_next, "prepared step waits", "prepared steps wait")} for a place in your queue (ready next)`);
  add(counts.with_agents, "handoff", null, "minor", "queue", `${plural(counts.with_agents, "step", "steps")} you handed off, with agents now`);
  add(counts.agents_working, "working", null, "minor working", "sessions", `${plural(counts.agents_working, "session", "sessions")} working right now`);
  fill("counts", chips);
}

// The last full sweep: `hint` beside "Full sweep now", `line` for Update's tooltip,
// `detail` for the sweep menu's tooltip, `time` for the exact time, and whether it failed.
function sweepInfo(state) {
  const sweep = state.last_sweep;
  if (state.sweep_running) {
    const since = clock(sweep.started_at);
    return { hint: `running since ${since}`, line: `A full sweep is running since ${since}.`, detail: `Started by ${actorWords(sweep.by)}`, time: sweep.started_at, failed: false };
  }
  if (sweep && sweep.error) {
    return { hint: `failed ${ago(sweep.finished_at)}`, line: `The last full sweep failed ${ago(sweep.finished_at)}.`, detail: sweep.error, time: sweep.finished_at, failed: true };
  }
  if (sweep && sweep.finished_at) {
    return { hint: `last ${ago(sweep.finished_at)}`, line: `Last full sweep ${ago(sweep.finished_at)}.`, detail: sweep.summary || "", time: sweep.finished_at, failed: false };
  }
  if (sweep) {
    return { hint: "stopped without finishing", line: "The last full sweep stopped without finishing.", detail: `Started ${clock(sweep.started_at)} by ${actorWords(sweep.by)}`, time: sweep.started_at, failed: true };
  }
  return { hint: "none yet", line: "No full sweep yet.", detail: "", time: null, failed: false };
}

// Whether the sweeper checks this step: it is among the first places of Fela's queue.
function isTop(step, state) {
  return state.queue.slice(0, state.check_top).some((top) => top.id === step.id);
}

function checkedTitle(step) {
  if (!step.checked_at) return "No agent has checked this step against live state yet";
  const what = step.check_note ? `: ${step.check_note}` : ", when it wrote the step";
  return `Checked ${ago(step.checked_at)} (${clock(step.checked_at)}) by ${actorWords(step.checked_by)}${what}`;
}

// When a top step was last checked against live state; the hover says by whom and what was checked.
function checkedMark(step, state) {
  const checking = Boolean(state.checking && state.checking.step_ids.includes(step.id));
  const stale = !step.checked_at || Date.now() - new Date(step.checked_at).getTime() > state.check_every_minutes * 60e3;
  const text = checking ? "checking…" : step.checked_at ? `checked ${ago(step.checked_at)}` : "not checked yet";
  return h("span", { class: `checked${checking ? " checking" : stale ? " stale" : ""}`, title: checkedTitle(step), text });
}

// Update says how fresh the check of the top steps is; the menu beside it runs a
// full sweep and says when the last one ran. A failed sweep turns that menu red.
function renderSweep(state) {
  const sweep = sweepInfo(state);
  const starting = ui.busy.has("update");
  const blocked = starting || state.sweep_running || Boolean(state.checking);
  const sweepMenu = menu("menu:sweep", "", [["Full sweep now", sweep.hint, fullSweep]]);
  const summary = sweepMenu.querySelector("summary");
  summary.className = `button sweep-summary${sweep.failed ? " fail" : ""}`;
  summary.setAttribute("aria-label", "Full sweep");
  summary.title = [`Full sweep: ${sweep.hint}`, sweep.detail].filter(Boolean).join("\n");
  if (sweep.time) summary.dataset.time = sweep.time;
  const entry = sweepMenu.querySelector(".menu-list button");
  entry.disabled = blocked;
  entry.title = "Collect, prepare and rank everything";
  if (sweep.failed) entry.querySelector(".when").classList.add("fail-text");
  fill("sweep-status", sweepMenu);

  const top = state.queue.slice(0, state.check_top);
  const checks = top.map((step) => step.checked_at).filter(Boolean).sort();
  const fresh = top.length > 0 && checks.length === top.length;
  let sub;
  if (starting) sub = "starting…";
  else if (state.sweep_running) sub = "sweeping…";
  else if (state.checking) sub = "checking…";
  else if (!top.length) sub = state.last_sweep && state.last_sweep.finished_at ? `swept ${ago(state.last_sweep.finished_at)}` : "";
  else if (!fresh) sub = "not checked yet";
  else sub = `checked ${ago(checks[0])}`;
  const button = document.getElementById("update");
  button.disabled = blocked;
  button.classList.toggle("busy", blocked);
  const subEl = document.getElementById("update-sub");
  subEl.textContent = sub;
  // The short form next to the icon: the age ("3 min") once the top steps are checked, else the word.
  // While busy it is empty and the pulsing dot shows.
  subEl.dataset.short = blocked ? "" : fresh ? ago(checks[0]).replace(/ ago$/, "").replace("just now", "now") : "Update";
  button.title = [
    top.length
      ? `Checks whether the top ${top.length === 1 ? "step is" : `${top.length} steps are`} still valid (u). This also runs by itself every ${state.check_every_minutes} min while this page is open.`
      : "Your queue is empty: Update runs a full sweep (u).",
    ...top.map((step, index) => `${index + 1}. ${clip(plainText(step.ask_html), 60)}: ${checkedTitle(step)}`),
    sweep.line,
  ].join("\n");
  if (sweep.time) button.dataset.time = sweep.time;
  else delete button.dataset.time;
}

function renderBanner(state) {
  const banners = state.warnings.map((warning) => h("div", { class: "banner", text: warning }));
  if (ui.error) {
    banners.unshift(h("div", { class: "banner fail", text: `Cockpit could not refresh: ${ui.error}. Showing what it had at ${ui.lastOk ? ui.lastOk.toLocaleTimeString() : "load"}.` }));
  }
  fill("banner", banners);
}

function renderNext(step, state) {
  ui.next = step || null;
  if (!step) {
    const waiting = state.counts.sessions_waiting;
    fill("next", h("div", { class: "card empty-card" },
      h("strong", { text: "Nothing prepared for you right now" }),
      waiting ? `${waiting} session${waiting === 1 ? " is" : "s are"} waiting below; a sweep turns them into steps.` : "Agents are on it. Update runs a full sweep to look for new asks."));
    return;
  }
  const head = sectionHead("Next up", ui.orderChanged && h("span", { class: "hint" },
    "The order changed since you looked · ",
    h("button", { class: "link-button", type: "button", onclick: () => { ui.order = null; render(false); } }, "re-sort")));
  // The keys that work on Next up live in its heading's tooltip.
  if (!TOUCH.matches) head.firstChild.title = "Keys: d done · x dismiss · z snooze 1 h · r reply · u update · f feedback on a part";
  fill("next", head, h("article", { class: "card next-card", "data-step": step.id }, stepBody(step, state, true)));
}

// group: "queue" (Fela's places), "ready" (ready next, waiting for a place) or "snoozed".
function queueRow(step, state, group) {
  const key = `step:${step.id}`;
  const snoozed = group === "snoozed";
  const age = { queue: ago(step.queued_at), ready: `ready ${ago(step.created_at)}`, snoozed: "" }[group];
  const open = ui.expanded.has(key);
  const firstReason = step.reasons[0];
  // Tags lead line 2, so the side column holds only times and titles keep one right edge.
  return h("div", { class: `row${open ? " open" : ""}${step.item.priority === "high" ? " high" : ""}`, "data-step": step.id },
    h("div", { class: "row-head", onclick: (event) => { if (!event.target.closest("a")) toggle(key); } },
      h("span", { class: "rank", title: rankTitle(step), text: Math.round(step.rank) }),
      h("div", { class: "row-main" },
        h("span", { class: "row-title", html: step.ask_html }),
        h("div", { class: "row-line2" },
          step.pin !== null && h("span", { class: "chip pin", title: pinLabel(step) }, icon("pin"), step.pin_position === null ? null : String(step.pin_position)),
          isNew(step) && h("span", { class: "chip new", text: "new" }),
          firstReason && h("span", { class: "chip", text: firstReason }),
          h("span", { class: "row-sub", text: step.item.title }))),
      h("div", { class: "row-side" },
        sentMark(step),
        group === "queue" && isTop(step, state) && checkedMark(step, state),
        snoozed
          ? h("span", { class: "row-age", "data-time": step.snoozed_until, text: `until ${when(new Date(step.snoozed_until))}` })
          : h("span", { class: "row-age", "data-time": group === "queue" ? step.queued_at : step.created_at, text: age }))),
    open && h("div", { class: "row-body" }, h("div", { class: "step-full" },
      snoozed && h("div", { class: "actions" },
        h("button", { class: "button", type: "button", title: "Back into your queue now", onclick: () => act(step, "snooze", { until: null }) },
          icon("clock"), h("span", { class: "label", text: "Unsnooze" }))),
      stepBody(step, state, false))));
}

// A group's summary: its name, its count, and what the group is in the tooltip.
function groupSummary(name, count, tip) {
  return h("span", { class: "group-name", title: tip }, name, h("span", { class: "group-count", text: count }));
}

function closedRecently(state) {
  const { steps, items } = state.closed_recently;
  if (!steps.length && !items.length) return null;
  const stepRows = steps.map((step) => h("li", {},
    h("div", { class: "closed-main" },
      h("span", { class: "row-title", html: step.ask_html }),
      h("span", { class: "row-sub", "data-time": step.closed_at, text: `${step.item_title} · ${step.status} by ${actorWords(step.updated_by)} ${ago(step.closed_at)}` })),
    h("button", { class: "button small", type: "button", title: "Back into your queue", onclick: () => act(step, "reopen") },
      icon("back"), h("span", { class: "label", text: "Reopen" }))));
  const itemRows = items.map((item) => h("li", {},
    h("div", { class: "closed-main" },
      h("span", { class: "row-title", text: item.title }),
      h("span", { class: "row-sub", "data-time": item.updated_at, text: `archived by ${actorWords(item.updated_by)} ${ago(item.updated_at)}` })),
    h("button", { class: "button small", type: "button", title: "Back into All work", onclick: () => patchItem(item, { archived: false }, null) },
      icon("back"), h("span", { class: "label", text: "Unarchive" }))));
  return disclosure("closed", "group", groupSummary("Closed", steps.length + items.length, "Steps and items closed in the last day; reopen one to bring it back."),
    h("ul", { class: "closed-list" }, stepRows, itemRows), false);
}

// Steps Fela handed off: who has each, since when, and what Fela wrote, or why it did not arrive.
function withAgents(state) {
  const steps = state.with_agents;
  if (!steps.length) return null;
  const sessions = sessionMap(state);
  const rows = steps.map((step) => {
    const handoff = step.handoff;
    const to = handoff.session_id
      ? sessionLabel(sessions.get(handoff.session_id), handoff.session_id)
      : `a new session in ${handoff.new_cwd.split("/").pop()}`;
    const failed = handoff.state === "failed";
    return h("li", { "data-step": step.id },
      h("div", { class: "closed-main" },
        h("span", { class: "row-title", html: step.ask_html }),
        h("span", { class: "row-sub handed", "data-time": handoff.created_at, title: `${step.item.title}\nHanded off to ${to} ${ago(handoff.created_at)}` },
          icon("handoff"), `${to} · ${ago(handoff.created_at)}`),
        failed
          ? h("span", { class: "row-sub fail-text", title: `Did not arrive: ${handoff.detail}`, text: "Did not arrive; retry under Messages" })
          : h("span", { class: "row-sub quote", title: `You wrote: ${handoff.text}`, text: `“${clip(linkWords(handoff.text), 160)}”` })),
      h("button", {
        class: "button small", type: "button", title: "Take back: into your queue, or ready next when your four places are full",
        onclick: () => act(step, "return"),
      }, icon("back"), h("span", { class: "label", text: "Take back" })));
  });
  return disclosure("with-agents", "group with-agents",
    groupSummary("With agents", steps.length, "Steps you handed off. Each comes back when its agent closes or returns it."),
    h("ul", { class: "closed-list" }, rows), false);
}

function renderQueue(rest, state) {
  const closed = closedRecently(state);
  const handed = withAgents(state);
  if (!rest.length && !state.ready_next.length && !state.snoozed.length && !handed && !closed) { fill("queue"); return; }
  const shown = ui.showAllQueue ? rest : rest.slice(0, QUEUE_TOP);
  const hidden = rest.length - shown.length;
  const list = rest.length
    ? h("div", { class: "list" },
        shown.map((step) => queueRow(step, state, "queue")),
        (hidden > 0 || ui.showAllQueue) && rest.length > QUEUE_TOP && h("div", { class: "more-row" },
          h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllQueue = !ui.showAllQueue; render(false); } },
            ui.showAllQueue ? "Show fewer" : `Show ${hidden} more`)))
    : null;
  const ready = state.ready_next.length
    ? disclosure("ready-next", "group", groupSummary("Ready next", state.ready_next.length,
        "Prepared and waiting for one of your four places; the strongest moves up when one frees. Pin one to see it now."),
        h("div", { class: "list" }, state.ready_next.map((step) => queueRow(step, state, "ready"))), false)
    : null;
  const snoozed = state.snoozed.length
    ? disclosure("snoozed", "group", groupSummary("Snoozed", state.snoozed.length, "Steps you snoozed; each comes back at its time."),
        h("div", { class: "list" }, state.snoozed.map((step) => queueRow(step, state, "snoozed"))), false)
    : null;
  fill("queue", sectionHead("Then", rest.length > 0 && h("span", { class: "hint", text: `${rest.length} more` })), list, ready, snoozed, handed, closed);
}

function renderWaiting(state) {
  const sessions = state.waiting_sessions;
  if (!sessions.length) { fill("waiting"); return; }
  const head = sectionHead("Sessions waiting");
  head.firstChild.title = "Sessions waiting for an answer, not prepared as steps yet. A sweep turns them into steps; you can answer directly.";
  fill("waiting",
    head,
    h("div", { class: "waiting-grid" }, sessions.map((session) => {
      const key = `msg:session:${session.session_id}`;
      const replying = ui.expanded.has(key);
      return h("div", { class: "card session-card", "data-session": session.session_id },
        h("div", { class: "name" }, stateDot("blocked"), h("span", { text: sessionLabel(session, session.session_id) }),
          h("span", { class: "meta", "data-time": session.updated_at, text: [(session.cwd || "").split("/").pop(), ago(session.updated_at)].filter(Boolean).join(" · ") })),
        h("div", { class: "needs", text: session.needs || session.detail || "Waiting for input" }),
        session.last_message_html && disclosure(`last:${session.session_id}`, "more", "Its last message",
          h("div", { class: "prose", html: session.last_message_html }), false),
        linkList(session.links),
        replying
          ? composer(key, { session, context: {}, project: null, handOff: null })
          : h("div", { class: "actions" }, h("button", { class: "button", type: "button", title: "Answer this session", onclick: () => toggle(key) },
              icon("reply"), h("span", { class: "label", text: "Reply" }))));
    })));
}

// Tool calls Fela's permission hooks reported (PERM-1): a session's dialog
// waiting for an answer, or a call auto mode blocked. A waiting dialog can be
// allowed once; a blocked call runs again only under a rule, so allowing it
// adds one to the settings file and Cockpit tells the session to retry. The
// rule box starts with a narrow suggestion, kept per request and list as a draft.

function requestKind(request) {
  return request.kind === "asked" ? "Waiting for your permission" : "Blocked by auto mode";
}

function ruleListOf(request) {
  const chosen = ui.choices.get(`perm:req:${request.id}`);
  if (chosen) return chosen;
  return request.suggested_rule ? "allow" : "auto";
}

function ruleDraftKey(request, list) {
  return `perm:req:${request.id}:${list}`;
}

function ruleDraft(request, list) {
  const key = ruleDraftKey(request, list);
  return ui.drafts.has(key) ? ui.drafts.get(key) : (list === "allow" ? request.suggested_rule : (request.suggested_sentences[0] || ""));
}

function withoutRequest(state, id) {
  const requests = state.permission_requests.filter((other) => other.id !== id);
  return { ...state, permission_requests: requests, counts: { ...state.counts, blocked: requests.length } };
}

// An answer takes the card off at once; if the server refuses, the card comes back
// in place with the reason on it, `undo` (or null) puts back what else changed, and
// a toast says it when the card is out of view. Resolves to whether the server took the answer.
function answerRequest(request, action, body, undo) {
  let answered = false;
  ui.requestErrors.delete(request.id);
  return run(`perm:req:${request.id}`, async () => {
    try {
      await optimistic((state) => withoutRequest(state, request.id),
        () => api("POST", `/api/permissions/requests/${request.id}/${action}`, body), undo);
      answered = true;
    } catch (error) {
      showRequestError(request, error.message);
      // With the card back in view its notice says it, and the toast that announced the answer goes.
      const notice = document.querySelector(`#blocked [data-request="${request.id}"] .request-error`);
      const box = notice && notice.getBoundingClientRect();
      if (box && box.top >= 0 && box.bottom <= window.innerHeight) { hideToast(); return; }
      throw new Error(`The answer did not go through, the call is back: ${error.message}`);
    }
  }, () => { if (ui.permissions && ui.permissions !== "loading") loadPermissions(); }).then(() => answered);
}

// The card's notice; null clears it.
function showRequestError(request, text) {
  if (text) ui.requestErrors.set(request.id, text); else ui.requestErrors.delete(request.id);
  render(false);
}

function allowWithRule(request) {
  const list = ruleListOf(request);
  const key = ruleDraftKey(request, list);
  const sent = ruleDraft(request, list);
  const rule = (sent || "").trim();
  if (!rule) {
    showRequestError(request, `Write the ${RULE_LISTS[list].name} first.`);
    const field = document.querySelector(`#blocked [data-key="${CSS.escape(key)}"]`);
    if (field) field.focus();
    return;
  }
  const ruleKey = `rule:${request.id}`;
  ui.expanded.delete(ruleKey);
  clearDraft(key, sent);
  const answering = answerRequest(request, "allow", { rule, list }, () => {
    ui.drafts.set(key, sent);
    saveDrafts();
    ui.expanded.add(ruleKey);
  });
  const then = request.kind === "denied" ? "; the session is told to retry" : "";
  toast(`Allowed and added the ${RULE_LISTS[list].name}${then}`, false, {
    label: "Remove rule",
    run: () => answering.then((answered) => { if (answered) removeRule(list, rule); }),
  });
}

// A blocked card is one line of who and what plus the command; the rule editor
// opens on the first press of "Add rule…" and the second press applies it.
function blockedRow(request, sessions) {
  const session = sessions.get(request.session_id);
  const asked = request.kind === "asked";
  const list = ruleListOf(request);
  const key = ruleDraftKey(request, list);
  const ruleKey = `rule:${request.id}`;
  const ruleOpen = ui.expanded.has(ruleKey);
  const callKey = `call:${request.id}`;
  const callOpen = ui.expanded.has(callKey);
  const summary = clip(request.summary, 80);
  const closeRule = () => { ui.expanded.delete(ruleKey); render(false); };
  const openRule = () => {
    ui.expanded.add(ruleKey);
    render(false);
    const field = document.querySelector(`#blocked [data-key="${CSS.escape(key)}"]`);
    if (field) field.focus();
  };
  const select = h("select", {
    "data-key": `perm:req:${request.id}:list`,
    title: list === "allow"
      ? "A tool rule lets every matching call run without asking and skips the auto-mode check."
      : "An auto-mode sentence tells the auto-mode check what is fine; it still judges each call.",
    onchange: () => { ui.choices.set(`perm:req:${request.id}`, select.value); render(false); },
  }, Object.entries(RULE_LISTS).map(([value, { name }]) => h("option", { value, selected: value === list }, name)));
  const box = list === "allow"
    ? h("input", { class: "field", type: "text", "data-key": key, spellcheck: "false", placeholder: RULE_LISTS.allow.placeholder })
    : h("textarea", { class: "field", rows: 2, "data-key": key, placeholder: RULE_LISTS.auto.placeholder });
  box.value = ruleDraft(request, list);
  // Auto-mode sentences to start from, from this one call to the general case; a press puts one in the box.
  const sentences = list === "auto" && request.suggested_sentences.length > 1 && h("div", {
    class: "sentence-options", role: "radiogroup", "aria-label": "Suggested sentences, from this call to the general case",
  }, request.suggested_sentences.map((sentence) => h("button", {
    class: "sentence-option", type: "button", role: "radio", "aria-checked": String(box.value === sentence), text: sentence,
    onclick: () => {
      box.value = sentence;
      box.dispatchEvent(new Event("input"));
      box.focus();
    },
  })));
  const error = ui.requestErrors.get(request.id);
  box.addEventListener("input", () => {
    ui.drafts.set(key, box.value);
    saveDrafts();
    if (sentences) for (const option of sentences.children) option.setAttribute("aria-checked", String(option.textContent === box.value));
    // Fela is changing what the notice was about: it goes.
    if (ui.requestErrors.delete(request.id)) box.closest(".blocked-card").querySelector(".request-error")?.remove();
  });
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); closeRule(); }
    else if (event.key === "Enter" && list === "allow") { event.preventDefault(); allowWithRule(request); }
  });
  const ruleButton = asked
    ? h("button", {
        class: "button", type: "button",
        title: ruleOpen ? `Let this call run and add the rule${list === "allow" ? " (Enter)" : ""}` : "Let this call run and add a rule, so matching calls run without asking",
        onclick: ruleOpen ? () => allowWithRule(request) : openRule,
      }, icon("plus"), ruleOpen ? "Allow and add rule" : "Allow and add rule…")
    : h("button", {
        class: "button", type: "button",
        title: ruleOpen ? "Add the rule, then tell the session to retry the call" : "Write a rule that lets this call run, then retry it",
        onclick: ruleOpen ? () => allowWithRule(request) : openRule,
      }, icon("plus"), ruleOpen ? "Add rule and retry" : "Add rule…");
  const cancel = ruleOpen && iconButton("x", "Close the rule editor (Esc)", { class: "button ghost", onclick: closeRule });
  const buttons = asked
    ? [
        h("button", { class: "button", type: "button",
          title: "Allow once: this one call runs. The session's own dialog stays open too; the first answer counts.",
          onclick: () => { answerRequest(request, "allow", { rule: null, list: null }, null); toast(`Allowed once: ${summary}`); } },
          icon("check"), "Allow"),
        ruleButton,
        cancel,
        h("button", { class: "button ghost push", type: "button", title: "Deny: the session is told you refused the call",
          onclick: () => { answerRequest(request, "deny", undefined, null); toast(`Denied: ${summary}`); } }, icon("x"), "Deny"),
      ]
    : [
        ruleButton,
        cancel,
        h("button", { class: "button ghost push", type: "button", title: "Dismiss: leave it blocked and take it off this list",
          onclick: () => { answerRequest(request, "dismiss", undefined, null); toast(`Dismissed: ${summary}`); } }, icon("x"), "Dismiss"),
      ];
  const call = h("pre", {
    class: `call${callOpen ? " expanded" : ""}`, title: request.summary,
    // A press shows the whole command, or clamps it again; selecting text to copy does not.
    onclick: (event) => {
      if (String(window.getSelection()) || !(callOpen || event.currentTarget.classList.contains("clipped"))) return;
      toggle(callKey);
    },
  }, request.summary);
  const where = request.cwd.split("/").pop() || request.cwd;
  return h("div", { class: `card blocked-card ${request.kind}${ruleOpen ? " rule-open" : ""}`, "data-session": request.session_id, "data-request": request.id },
    h("div", { class: "blocked-head" },
      h("span", { class: `kind ${request.kind}`, title: requestKind(request) }, icon(asked ? "shield" : "ban")),
      h("b", { class: "who", text: sessionLabel(session, request.session_id) }),
      h("span", { class: "meta", "data-time": request.last_at, text: `${where} · ${ago(request.last_at)}` }),
      request.count > 1 && h("span", { class: "chip", title: `Auto mode blocked this call ${request.count} times`, text: `×${request.count}` })),
    h("div", { class: "actions" }, buttons),
    request.description && h("p", { class: "about", title: "What the session says this call is for", text: request.description }),
    call,
    request.reason && h("p", { class: "reason", title: `Auto mode's reason: ${request.reason}`, text: request.reason }),
    ruleOpen && h("div", { class: "rule-draft" }, select, box, sentences),
    error && h("p", { class: "request-error", role: "alert" }, icon("alert"), h("span", { text: error })));
}

function renderBlocked(state) {
  const requests = state.permission_requests;
  if (!requests.length) { fill("blocked"); return; }
  const sessions = sessionMap(state);
  const head = sectionHead("Blocked and waiting");
  head.firstChild.title = "Tool calls your sessions need permission for. Amber ones wait for your yes; red ones auto mode blocked.";
  fill("blocked", head, h("div", { class: "blocked-list" }, requests.map((request) => blockedRow(request, sessions))));
}

function itemRow(item, state, sessions) {
  const key = `item:${item.id}`;
  const open = ui.expanded.has(key);
  const linked = item.sessions.map((sessionId) => [sessionId, sessions.get(sessionId)]);
  const primary = linked[0];
  const goals = [
    ...state.goals.this_week.goals.map((goal) => [goal.id, goal.text]),
    ...state.goals.last_week.goals.map((goal) => [goal.id, `Last week: ${goal.text}`]),
  ];
  const tags = [goalChip(item, state), blocksChip(item), waitingChips(item, sessions)].flat().filter(Boolean);
  // A closed row's line 2 keeps one line: the first tags (one on a phone), then "+N" with the rest in
  // its tooltip. An open row shows them all.
  const rowTags = open ? tags.length : PHONE.matches ? 1 : ROW_TAGS;
  const extra = tags.slice(rowTags);
  const shownTags = extra.length
    ? [...tags.slice(0, rowTags), h("span", { class: "chip more-tags", title: extra.map((chip) => chip.title || chip.textContent).join("\n"), text: `+${extra.length}` })]
    : tags;
  // An open row shows the full note in its body; the head keeps the tags.
  const note = !open && item.summary;
  const head = h("div", { class: "row-head", onclick: () => toggle(key) },
    h("div", { class: "row-main" },
      h("span", { class: "row-title", text: item.title }),
      (tags.length > 0 || note) && h("div", { class: "row-line2" },
        shownTags,
        note && h("span", { class: "row-sub", text: item.summary }))),
    h("div", { class: "row-side" },
      item.open_steps > 0 && h("span", { class: "chip high count-chip", title: `${item.open_steps} step${item.open_steps === 1 ? "" : "s"} of this item wait for you`, text: item.open_steps }),
      stageChip(item.stage),
      linked.slice(0, 3).map(([sessionId, session]) => stateDot(session ? session.state : "stopped", sessionLabel(session, sessionId))),
      h("span", { class: "row-age", "data-time": item.updated_at, text: ago(item.updated_at) })));
  if (!open) return h("div", { class: `row${item.priority === "high" ? " high" : ""}`, "data-item": item.id }, head);
  const blocksKey = `blocks:${item.id}`;
  const blocks = h("input", { "data-key": blocksKey, value: ui.drafts.get(blocksKey) ?? item.blocks, placeholder: "whose goal, in words" });
  blocks.addEventListener("input", () => { ui.drafts.set(blocksKey, blocks.value); saveDrafts(); });
  blocks.addEventListener("keydown", (event) => { if (event.key === "Enter") blocks.blur(); });
  blocks.addEventListener("change", () => {
    if (!blocks.isConnected) return; // A redraw replaced this box; its draft is in the new one.
    const sent = blocks.value;
    const fields = { blocks: sent.trim() };
    clearDraft(blocksKey, sent);
    run(`item:${item.id}:${++ui.sendCount}`, () => optimistic((shown) => withItem(shown, item, fields),
      () => api("PATCH", `/api/items/${item.id}`, fields),
      () => { ui.drafts.set(blocksKey, sent); saveDrafts(); }), null);
  });
  // A select gives up focus once Fela has chosen, so the redraw after the change can update the row.
  const choose = (select, fields) => { select.blur(); patchItem(item, fields, null); };
  const goal = h("select", { "data-key": `goal-of:${item.id}`, onchange: () => choose(goal, { goal_id: goal.value ? Number(goal.value) : null }) },
    h("option", { value: "", selected: item.goal_id === null }, "No goal"),
    goals.map(([id, text]) => h("option", { value: id, selected: id === item.goal_id }, clip(text, 60))));
  const stage = h("select", { "data-key": `stage-of:${item.id}`, onchange: () => choose(stage, { stage: stage.value || null }) },
    h("option", { value: "", selected: item.stage === null }, "—"),
    Object.entries(STAGE_LABELS).map(([value, label]) => h("option", { value, selected: value === item.stage }, label)));
  return h("div", { class: `row open${item.priority === "high" ? " high" : ""}`, "data-item": item.id }, head,
    h("div", { class: "row-body" },
      h("div", { class: "step-context flow" }, dotted([item.project && h("span", { text: item.project }),
        h("span", { class: "meta", "data-time": item.updated_at, text: `${item.key} · updated by ${actorWords(item.updated_by)} ${ago(item.updated_at)}` })])),
      item.summary && h("p", { class: "item-note", text: item.summary }),
      linkList(item.links),
      linked.length > 0 && h("div", { class: "session-list" }, linked.map(([sessionId, session]) =>
        h("span", {}, stateDot(session ? session.state : "stopped"), sessionLabel(session, sessionId),
          h("span", { class: "meta", text: session ? `${session.state}${session.detail ? ` · ${clip(session.detail, 80)}` : ""}` : "not running" })))),
      h("div", { class: "item-controls" },
        h("label", { text: "Priority" }),
        h("div", { class: "seg" }, ["high", "normal", "low"].map((value) =>
          h("button", { type: "button", class: item.priority === value ? "on" : "", onclick: () => patchItem(item, { priority: value }, null) },
            value[0].toUpperCase() + value.slice(1)))),
        h("label", { text: "Goal" }), goal,
        h("label", { text: "Stage" }), stage,
        h("label", { text: "Blocks" }), blocks),
      h("div", { class: "actions" },
        h("button", { class: "button", type: "button", title: "Archive: off All work, with its steps; Closed keeps it for a day", onclick: () => patchItem(item, { archived: true }, {
          text: `Archived: ${item.title}`,
          undo: { label: "Undo", run: () => patchItem(item, { archived: false }, null) },
        }) }, icon("archive"), h("span", { class: "label", text: "Archive" }))),
      composer(`msg:item:${item.id}`, {
        session: primary ? {
          session_id: primary[0],
          name: primary[1] ? primary[1].name : "",
          state: primary[1] ? primary[1].state : "unknown",
          alive: primary[1] ? primary[1].alive : false,
        } : null,
        context: { item_id: item.id },
        project: item.project,
        handOff: null,
      })));
}

function renderWork(state) {
  const sessions = sessionMap(state);
  const add = h("input", { class: "field", "data-key": "add-task", placeholder: "Add a task…", value: ui.drafts.get("add-task") || "" });
  add.addEventListener("input", () => ui.drafts.set("add-task", add.value));
  // The box empties at once; the new item shows with the next state. If the server refuses, the words go back.
  add.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !add.value.trim()) return;
    const sent = add.value;
    const title = sent.trim();
    clearDraft("add-task", sent);
    add.value = "";
    toast(`Added: ${title}`);
    run(`add-task:${++ui.sendCount}`, async () => {
      try {
        await api("PUT", "/api/items", { key: `note:${Date.now().toString(36)}`, title });
      } catch (error) {
        restoreDraft("add-task", sent);
        throw new Error(`Not added: ${error.message}`);
      }
    }, null);
  });
  const groups = BALLS.map(([ball, label]) => {
    const items = state.items.filter((item) => item.ball === ball);
    if (!items.length) return null;
    return disclosure(`ball:${ball}`, `group ${ball}`, [label, h("span", { class: "group-count", text: items.length })],
      h("div", { class: "list" }, items.map((item) => itemRow(item, state, sessions))), !BALLS_COLLAPSED.has(ball));
  });
  fill("work",
    sectionHead("All work", h("span", { class: "spacer" }), h("div", { class: "add-task" }, add)),
    state.items.length ? groups : h("div", { class: "list" }, h("div", { class: "empty", text: "Nothing on Cockpit yet. A sweep fills this in from sessions, GitHub, Linear and Slack." })));
}

function renderGoals(state) {
  const week = state.goals.this_week;
  const counts = new Map();
  for (const item of state.items) if (item.goal_id !== null) counts.set(item.goal_id, (counts.get(item.goal_id) || 0) + 1);
  // A save shows the new list at once; if the server refuses, the words go back into their boxes.
  const save = (goals) => {
    const sent = [...ui.drafts].filter(([key]) => key.startsWith("goal:"));
    for (const [key, text] of sent) clearDraft(key, text);
    const shownGoals = goals.map((goal) => ({ id: goal.id ?? `local-${++ui.sendCount}`, text: goal.text }));
    return run(`goals:${++ui.sendCount}`, async () => {
      try {
        await optimistic(
          (shown) => ({ ...shown, goals: { ...shown.goals, this_week: { ...shown.goals.this_week, goals: shownGoals } } }),
          () => api("PUT", `/api/goals/${week.week}`, { goals }),
          () => { for (const [key, text] of sent) ui.drafts.set(key, text); saveDrafts(); });
      } catch (error) {
        throw new Error(`Goals not saved: ${error.message}`);
      }
    }, null);
  };
  // A goal added a moment ago has no id from the server yet; it goes as a new one.
  const current = () => week.goals.map((goal) => ({
    ...(typeof goal.id === "number" ? { id: goal.id } : {}),
    text: (ui.drafts.get(`goal:${goal.id}`) ?? goal.text).trim(),
  }));
  const rows = week.goals.map((goal, index) => {
    const input = h("textarea", { class: "field", rows: 1, "data-key": `goal:${goal.id}` });
    input.value = ui.drafts.get(`goal:${goal.id}`) ?? goal.text;
    input.addEventListener("input", () => ui.drafts.set(`goal:${goal.id}`, input.value));
    input.addEventListener("change", () => { if (input.isConnected) save(current().filter((entry) => entry.text)); });
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); input.blur(); } });
    const count = counts.get(goal.id) || 0;
    return h("li", {}, input,
      h("span", { class: "goal-count", title: count ? `${count} item${count === 1 ? " has" : "s have"} this goal` : "No item has this goal yet", text: count || "" }),
      iconButton("x", "Remove this goal", { class: "button small ghost", onclick: () => save(current().filter((_, other) => other !== index)) }));
  });
  const adder = h("textarea", { class: "field", rows: 1, "data-key": "goal:new", placeholder: week.goals.length ? "Add a goal…" : "What must happen this week?" });
  adder.value = ui.drafts.get("goal:new") || "";
  adder.addEventListener("input", () => ui.drafts.set("goal:new", adder.value));
  adder.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (adder.value.trim()) save([...current().filter((entry) => entry.text), { text: adder.value.trim() }]);
  });
  const last = state.goals.last_week;
  fill("goals",
    sectionHead("Goals", h("span", { class: "hint", text: `week ${week.week.split("-W")[1]}` })),
    h("ul", { class: "goal-list" }, rows, h("li", {}, adder)),
    last.goals.length > 0 && disclosure("last-week", "last-week", ["Last week", h("span", { class: "group-count", text: last.goals.length })],
      h("ul", {}, last.goals.map((goal) => h("li", { text: goal.text }))), false));
}

function renderGuidance(state) {
  const key = "guidance";
  const dirty = () => ui.drafts.has(key) && ui.drafts.get(key) !== state.guidance;
  const area = draftArea(key, "e.g. Attractiveness work first this week. Slack replies to Cody before reviews.", 3, state.guidance);
  const marker = h("span", { class: "meta" });
  // Saved at once; if the server refuses, the words stay in the box as not saved.
  const save = () => {
    const sent = ui.drafts.get(key) ?? state.guidance;
    clearDraft(key, sent);
    toast("Guidance saved; every sweep reads it");
    return run(`${key}:${++ui.sendCount}`, async () => {
      try {
        await optimistic((shown) => ({ ...shown, guidance: sent }), () => api("PUT", "/api/guidance", { text: sent }),
          () => { ui.drafts.set(key, sent); saveDrafts(); });
      } catch (error) {
        throw new Error(`Guidance not saved: ${error.message}`);
      }
    }, null);
  };
  const button = h("button", { class: "button small", type: "button", title: "Every sweep reads it before it ranks", onclick: save }, "Save");
  const mark = () => {
    marker.textContent = dirty() ? "Not saved" : "";
    button.disabled = !dirty();
  };
  area.addEventListener("input", mark);
  mark();
  const feedbackKey = "fb:general";
  const guidanceHead = sectionHead("How to prioritise");
  guidanceHead.firstChild.title = "Standing instructions. Every sweep reads them before it ranks.";
  const pointWords = `${TOUCH.matches ? "Tap" : "Click"} any part of the page to comment on it${keyHint(" (f)")}`;
  fill("guidance",
    guidanceHead,
    area,
    h("div", { class: "panel-foot" }, marker, button),
    h("div", { class: "section-head" }, h("h2", { text: "Feedback" }),
      state.unread_feedback > 0 && h("span", { class: "hint", title: `${state.unread_feedback} not read by a sweep yet`, text: `${state.unread_feedback} unread` })),
    draftArea(feedbackKey, "Anything Cockpit got wrong or should do differently", 2, ""),
    h("div", { class: "panel-foot" },
      h("button", { class: "link-button", type: "button", title: pointWords, onclick: startPicking }, icon("target"), "Point at a part"),
      h("span", { class: "meta" }),
      h("button", { class: "button small", type: "button", title: "A sweep reads it within minutes", onclick: () => sendFeedback(feedbackKey, { target: "", quote: "" }, null) },
        icon("send"), "Send")));
}

function sessionOrder(session) {
  return { blocked: 0, working: 1, failed: 2, done: 3, stopped: 4 }[session.state] ?? 5;
}

function renderSessions(state) {
  const linked = new Set(state.linked_sessions);
  const sessions = [...state.sessions].sort((a, b) => sessionOrder(a) - sessionOrder(b) || (b.updated_at || "").localeCompare(a.updated_at || ""));
  const shown = ui.showAllSessions ? sessions : sessions.slice(0, SESSIONS_TOP);
  const newKey = "msg:new-session";
  fill("sessions",
    sectionHead("Sessions", state.counts.agents_working > 0 && h("span", { class: "hint", text: `${state.counts.agents_working} working` })),
    sessions.length
      ? h("ul", { class: "side-list" }, shown.map((session) => {
          // Its own key: a waiting session also has a card with a composer keyed msg:session:<id>.
          const key = `msg:side:${session.session_id}`;
          const open = ui.expanded.has(key);
          return h("li", { "data-session": session.session_id },
            h("div", { class: "side-row", onclick: () => toggle(key) },
              stateDot(session.state, `${session.state}${session.alive ? " · live" : ""}`),
              h("span", { class: "name", text: sessionLabel(session, session.session_id) }),
              session.is_sweep
                ? h("span", { class: "chip", text: "sweep" })
                : !linked.has(session.session_id) && h("span", { class: "chip", text: "not on Cockpit" }),
              h("span", { class: "row-age", "data-time": session.updated_at, text: ago(session.updated_at) })),
            (session.needs || session.detail) && h("div", { class: "side-detail", text: session.needs || session.detail }),
            open && composer(key, { session, context: {}, project: null, handOff: null }));
        }))
      : h("p", { class: "note", text: "No sessions in the last day." }),
    sessions.length > SESSIONS_TOP && h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllSessions = !ui.showAllSessions; render(false); } },
      ui.showAllSessions ? "Show fewer" : `Show all ${sessions.length}`),
    disclosure("start-session", "more", [icon("plus"), "Start a new session"],
      composer(newKey, { session: null, context: {}, project: null, handOff: null }), false));
}

// A retry shows the message as sending at once; if the server refuses, it shows as failed again.
function retryMessage(message) {
  toast("Retrying");
  return run(`retry:${message.id}`, async () => {
    try {
      await optimistic(
        (shown) => ({ ...shown, messages: shown.messages.map((other) => other.id === message.id ? { ...other, state: "sending", detail: "" } : other) }),
        () => api("POST", `/api/messages/${message.id}/retry`), null);
    } catch (error) {
      throw new Error(`Retry refused: ${error.message}`);
    }
  }, null);
}

// Failed messages always show, then the newest MESSAGES_TOP; the rest behind "Show all".
function renderMessages(state) {
  const sessions = sessionMap(state);
  const target = (message) => {
    if (message.session_id) return sessionLabel(sessions.get(message.session_id), message.session_id);
    return message.new_name ? `new: ${message.new_name}` : "new session";
  };
  let newest = 0;
  const shown = ui.showAllMessages ? state.messages : state.messages.filter((message) => message.state === "failed" || newest++ < MESSAGES_TOP);
  const hidden = state.messages.length - shown.length;
  fill("messages",
    sectionHead("Messages"),
    state.messages.length
      ? h("ul", { class: "side-list" }, shown.map((message) => h("li", { class: `msg ${message.state}`, "data-message": message.id },
          h("div", { class: "msg-head" },
            message.state === "failed"
              ? h("span", { class: "state failed", text: "failed" })
              : h("span", { class: `state-dot ${message.state}`, title: MESSAGE_STATES[message.state] }),
            h("span", { class: "to", text: `→ ${target(message)}` }),
            message.author !== "fela" && h("span", { text: `from ${actorWords(message.author)}` }),
            h("span", { class: "row-age", "data-time": message.created_at, text: clock(message.created_at) })),
          h("div", { class: "msg-text", title: message.text, text: linkWords(message.text) }),
          message.detail && h("div", { class: "msg-detail", text: message.detail }),
          message.state === "failed" && h("div", {}, h("button", {
            class: "button small", type: "button", title: "Send it again", onclick: () => retryMessage(message),
          }, icon("retry"), "Retry")))),
          (hidden > 0 || ui.showAllMessages) && state.messages.length > MESSAGES_TOP && h("li", { class: "more-row" },
            h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllMessages = !ui.showAllMessages; render(false); } },
              ui.showAllMessages ? "Show fewer" : `Show all ${state.messages.length}`)))
      : h("p", { class: "note", text: "Messages you send from Cockpit show here with their delivery state." }));
}

// Patterns load when Fela opens the panel, and again only on Reload: they move slowly.
function loadPatterns() {
  ui.patterns = "loading";
  ui.patternsError = "";
  renderPatterns();
  api("GET", `/api/patterns?days=${PATTERN_DAYS}`)
    .then((report) => { ui.patterns = report; }, (error) => { ui.patterns = null; ui.patternsError = error.message; })
    .finally(renderPatterns);
}

function patternsBody(report) {
  const kinds = report.by_kind.map((row) => {
    const parts = [["made", row.created], ["done", row.done], ["closed by agents", row["closed by agents"]],
      ["dismissed", row.dismissed], ["withdrawn", row.withdrawn], ["reopened", row.reopened],
      ["raised", row.raised], ["lowered", row.lowered], ["pinned", row.pinned], ["snoozed", row.snoozed],
      ["handed off", row["handed off"]]]
      .filter(([, count]) => count);
    return h("li", {}, h("b", { text: row.name }), `: ${parts.map(([words, count]) => `${count} ${words}`).join(" · ")}`);
  });
  const sweeps = report.sweeps.slice(0, 5).map((sweep) => h("li", { "data-time": sweep.started_at },
    `${ago(sweep.started_at)}: ${sweep.minutes === null ? "not finished" : `${sweep.minutes} min`}, ${sweep.steps_put} steps`,
    sweep.minutes_to_first_step !== null && `, first after ${sweep.minutes_to_first_step} min`,
    sweep.error && h("span", { class: "fail-text", text: ` · ${sweep.error}` })));
  return [
    h("h3", { text: "Repeats" }),
    report.repeats.length
      ? h("ul", { class: "pattern-list" }, report.repeats.map((repeat) => h("li", { text: repeat })))
      : h("p", { class: "note", text: "Nothing repeated often enough to flag." }),
    kinds.length > 0 && [h("h3", { text: "Steps by kind" }), h("ul", { class: "pattern-list" }, kinds)],
    h("p", { class: "note" },
      report.median_minutes_to_done !== null && `Median time to your done: ${span(report.median_minutes_to_done)}. `,
      `Messages: ${report.messages.sent} sent, ${report.messages.failed} failed.`),
    sweeps.length > 0 && [h("h3", { text: "Recent sweeps" }), h("ul", { class: "pattern-list" }, sweeps)],
    h("div", { class: "panel-foot" }, h("button", { class: "button small", type: "button", onclick: loadPatterns }, "Reload")),
  ];
}

function renderPatterns() {
  let body;
  if (ui.patternsError) {
    body = [h("p", { class: "note fail-text", text: `Could not load patterns: ${ui.patternsError}` }),
      h("div", { class: "panel-foot" }, h("button", { class: "button small", type: "button", onclick: loadPatterns }, "Retry"))];
  } else if (ui.patterns === null || ui.patterns === "loading") {
    body = h("p", { class: "note", text: "Loading…" });
  } else {
    body = patternsBody(ui.patterns);
  }
  const el = disclosure("patterns", "more", `Patterns · last ${PATTERN_DAYS} days`, body, false);
  // Redraws set `open` too, which fires toggle again: load only what has not been asked for.
  el.addEventListener("toggle", () => { if (el.open && ui.patterns === null && !ui.patternsError) loadPatterns(); });
  fill("patterns", el);
}

// Permission rules live in Fela's Claude Code settings file, not on the board:
// they load when Fela opens the panel, and each change answers with the new lists.
function loadPermissions() {
  ui.permissions = "loading";
  ui.permissionsError = "";
  renderPermissions();
  api("GET", "/api/permissions")
    .then((rules) => { ui.permissions = rules; }, (error) => { ui.permissions = null; ui.permissionsError = error.message; })
    .finally(renderPermissions);
}

const RULE_LISTS = {
  allow: { name: "tool rule", placeholder: "Bash(npm test *)" },
  auto: { name: "auto-mode sentence", placeholder: "Running the test suites in ~/dev/keeper checkouts is fine." },
};

// Rule changes show in the lists at once; if the settings file refuses one, the
// lists go back, `undo` (or null) puts back what else changed, and the toast says why.
function changeRules(list, rule, change, undo) {
  const before = ui.permissions;
  const loaded = before && before !== "loading";
  if (loaded) {
    const rules = change === "add" ? [...before[list].filter((other) => other !== rule), rule] : before[list].filter((other) => other !== rule);
    ui.permissions = { ...before, [list]: rules };
    renderPermissions();
  }
  return run(`perm:${change}:${list}:${++ui.sendCount}`, async () => {
    try {
      const answer = await api("POST", change === "add" ? "/api/permissions/rules" : "/api/permissions/rules/remove", { list, rule });
      ui.permissions = answer;
      if (change === "add" && !answer.added) toast(`Already there: ${answer.rule}`);
    } catch (error) {
      if (loaded) ui.permissions = before;
      if (undo) undo();
      renderPermissions();
      throw new Error(`${change === "add" ? "Not added" : "Not removed"}: ${error.message}`);
    }
  }, null);
}

function addRule(list) {
  const key = `perm:add:${list}`;
  const sent = ui.drafts.get(key) || "";
  const rule = sent.trim();
  if (!rule) { toast(`Write the ${RULE_LISTS[list].name} first`, true); return; }
  clearDraft(key, sent);
  toast(`Added: ${rule}`);
  changeRules(list, rule, "add", () => restoreDraft(key, sent));
}

function removeRule(list, rule) {
  const removing = changeRules(list, rule, "remove", null);
  toast(`Removed: ${rule}`, false, { label: "Undo", run: () => removing.then(() => changeRules(list, rule, "add", null)) });
}

function ruleList(list, rules) {
  if (!rules.length) return h("p", { class: "note", text: "None yet." });
  return h("ul", { class: "rule-list" }, rules.map((rule) => h("li", {},
    list === "allow" ? h("code", { text: rule }) : h("span", { text: rule }),
    iconButton("x", "Remove this rule", { class: "button small ghost", onclick: () => removeRule(list, rule) }))));
}

function ruleAdder(list) {
  const key = `perm:add:${list}`;
  const box = list === "allow"
    ? h("input", { class: "field", type: "text", "data-key": key, placeholder: RULE_LISTS[list].placeholder, spellcheck: "false" })
    : h("textarea", { class: "field", rows: 2, "data-key": key, placeholder: RULE_LISTS[list].placeholder });
  box.value = ui.drafts.get(key) || "";
  box.addEventListener("input", () => { ui.drafts.set(key, box.value); saveDrafts(); });
  if (list === "allow") box.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); addRule(list); } });
  return [box, h("div", { class: "panel-foot" },
    h("button", { class: "button small", type: "button", onclick: () => addRule(list) }, icon("plus"), "Add"))];
}

function permissionsBody(rules) {
  return [
    h("h3", { text: "Tool rules" }),
    h("p", { class: "note", text: "A tool call that matches one of these runs without asking you, and in auto mode it also skips the auto-mode check." }),
    ruleList("allow", rules.allow),
    ruleAdder("allow"),
    h("h3", { text: "Auto-mode sentences" }),
    h("p", { class: rules.auto_keeps_defaults ? "note" : "note fail-text", text: rules.auto_keeps_defaults
      ? "The auto-mode check weighs these when it decides whether an action is fine. Claude Code's built-in sentences stay in force next to them."
      : "This list replaces Claude Code's built-in sentences: only what is written here counts." }),
    ruleList("auto", rules.auto),
    ruleAdder("auto"),
    h("p", { class: "note" }, `Mode: ${rules.mode}. Stored in `, h("code", { text: rules.path }), "."),
  ];
}

function renderPermissions() {
  let body;
  if (ui.permissionsError) {
    body = [h("p", { class: "note fail-text", text: `Could not read the rules: ${ui.permissionsError}` }),
      h("div", { class: "panel-foot" }, h("button", { class: "button small", type: "button", onclick: loadPermissions }, "Retry"))];
  } else if (ui.permissions === null || ui.permissions === "loading") {
    body = h("p", { class: "note", text: "Loading…" });
  } else {
    body = permissionsBody(ui.permissions);
  }
  const el = disclosure("permissions", "more", "Permissions", body, false);
  el.addEventListener("toggle", () => { if (el.open && ui.permissions === null && !ui.permissionsError) loadPermissions(); });
  fill("permissions", el);
}

function renderStatus() {
  const el = document.getElementById("status");
  if (ui.error) {
    el.className = "status-line fail";
    el.textContent = `Not updated since ${ui.lastOk ? ui.lastOk.toLocaleTimeString() : "the page loaded"}: ${ui.error}`;
  } else if (ui.lastOk) {
    el.className = "status-line";
    el.textContent = `Updated ${ui.lastOk.toLocaleTimeString()} · refreshes every ${POLL_MS / 1000} s`;
  }
}

// Rendering keeps what Fela is doing: focus and caret, open sections, drafts.

const FIELDS = "input, textarea, select";

function captureFocus() {
  const el = document.activeElement;
  if (!el || !el.matches(FIELDS)) return null;
  return { key: el.dataset.key || "", start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop };
}

function restoreFocus(focus) {
  if (!focus) return;
  const el = focus.key && document.querySelector(`[data-key="${CSS.escape(focus.key)}"]`);
  if (!el) {
    // The box Fela was typing in is gone; what they type next must not hit d/x/z.
    if (!document.activeElement || !document.activeElement.matches(FIELDS)) ui.focusLost = true;
    return;
  }
  if (el === document.activeElement) return;
  el.focus({ preventScroll: true });
  if (typeof focus.start === "number" && el.setSelectionRange) {
    try { el.setSelectionRange(focus.start, focus.end); } catch { /* select elements */ }
  }
  el.scrollTop = focus.scroll;
}

// Each entry: the page sections one renderer fills.
const SECTIONS = [
  [["blocked"], renderBlocked],
  [["next", "queue"], renderSteps],
  [["waiting"], renderWaiting],
  [["work"], renderWork],
  [["goals"], renderGoals],
  [["guidance"], renderGuidance],
  [["sessions"], renderSessions],
  [["messages"], renderMessages],
  [["patterns"], renderPatterns],
  [["permissions"], renderPermissions],
];

function renderSteps(state) {
  const queue = displayedQueue(state.queue);
  renderNext(queue[0], state);
  renderQueue(queue.slice(1), state);
}

function holdsField(ids) {
  const el = document.activeElement;
  return Boolean(el && el.matches(FIELDS) && ids.some((id) => document.getElementById(id).contains(el)));
}

function safeRender() {
  const selection = window.getSelection();
  const pressed = ui.pressedAt !== null && performance.now() - ui.pressedAt < PRESS_HOLD_MS;
  if (pressed || (selection && !selection.isCollapsed && selection.toString().trim())) {
    ui.pendingRender = true;
    renderStatus();
    return;
  }
  const keepFocused = !ui.actionRender;
  ui.actionRender = false;
  render(keepFocused);
}

// `keepFocused`: a poll leaves alone the section Fela is typing in or choosing
// from, and catches up on a later poll once they have left it. After their own
// action or click everything redraws, and focus returns to the same box.
function render(keepFocused) {
  if (!ui.state) return;
  const state = drawn(ui.state);
  ui.pendingRender = false;
  const focus = captureFocus();
  // motion.js animates the steps and rows that this redraw adds, removes or moves.
  Motion.redraw(() => {
    renderCounts(state);
    renderSweep(state);
    renderBanner(state);
    for (const [ids, draw] of SECTIONS) {
      if (keepFocused && holdsField(ids)) { ui.pendingRender = true; continue; }
      draw(state);
    }
  });
  renderStatus();
  restoreFocus(focus);
  markClippedCalls();
  ui.renderedAt = Date.now();
}

// A command clamped to its lines fades at the bottom; the class says it is cut.
function markClippedCalls() {
  for (const call of document.querySelectorAll("#blocked pre.call")) {
    call.classList.toggle("clipped", !call.classList.contains("expanded") && call.scrollHeight > call.clientHeight + 1);
  }
}

function toggle(key) {
  if (ui.expanded.has(key)) ui.expanded.delete(key); else ui.expanded.add(key);
  render(false);
}

// Events

// Single-key shortcuts act on the Next up step. They hold back while Fela may
// still be typing: right after Fela's text box vanished, or with an unsent reply
// or feedback on that step.
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
  if (event.key === "Escape" && ui.picking) { stopPicking(); return; }
  if (event.key === "Escape" && ui.pick) { closePick(); return; }
  if (event.target.closest && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (event.key === "f") {
    event.preventDefault();
    if (ui.picking) stopPicking(); else startPicking();
    return;
  }
  if (ui.picking) return;
  if (event.key === "u") {
    event.preventDefault();
    update();
    return;
  }
  const step = ui.next;
  if (!step) return;
  if (event.key === "r") {
    const area = document.querySelector(`[data-key="msg:step:${step.id}"]`);
    if (area) { event.preventDefault(); area.focus(); }
    return;
  }
  if (!["d", "x", "z"].includes(event.key)) return;
  if (ui.focusLost) {
    toast("Shortcut ignored: the box you were typing in closed. Click the page to use shortcuts again.", true);
    return;
  }
  const unsent = [`msg:step:${step.id}`, `fb:step:${step.id}`].some((key) => (ui.drafts.get(key) || "").trim());
  if (unsent) {
    toast("Shortcut ignored: this step has an unsent reply or feedback. Send or clear it first.", true);
    return;
  }
  if (event.key === "d") act(step, "done");
  else if (event.key === "x") act(step, "dismiss");
  else act(step, "snooze", { until: isoUtc(new Date(Date.now() + 3600e3)) });
});

for (const type of ["pointerdown", "focusin"]) {
  document.addEventListener(type, () => { ui.focusLost = false; });
}

// In feedback mode a click picks the part instead of acting on it: it runs
// first (capture) and stops the click before any button, link or row sees it.
const PICK_CONTROLS = "#pick-bar, #pick-box, #feedback-mode";

document.addEventListener("click", (event) => {
  if (!ui.picking || event.target.closest(PICK_CONTROLS)) return;
  const el = event.target.closest(PICKABLE);
  if (!el) return;
  event.preventDefault();
  event.stopPropagation();
  choosePick(el);
}, true);

document.addEventListener("pointerover", (event) => {
  if (!ui.picking) return;
  const el = event.target.closest(PICKABLE);
  markHover(el && !el.closest(PICK_CONTROLS) ? el : null);
});

document.addEventListener("click", (event) => {
  for (const open of document.querySelectorAll("details.menu[open]")) {
    if (!open.contains(event.target)) open.open = false;
  }
});

document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  // Catch up once a text selection is released; a box Fela is typing in moves the caret, which is no reason to redraw.
  const typing = document.activeElement && document.activeElement.matches(FIELDS);
  if (ui.pendingRender && selection && selection.isCollapsed && !typing) safeRender();
});

// A redraw swaps a section's buttons for new ones, so one between Fela's press and the click
// drops the click: pressing a button moves focus out of a box, which lets a waiting redraw run.
// Redraws wait from the press until the click has landed, or the press ended without one.
function releasePress(delay) {
  clearTimeout(ui.releaseTimer);
  ui.releaseTimer = setTimeout(() => {
    ui.pressedAt = null;
    if (ui.pendingRender) safeRender();
  }, delay);
}
document.addEventListener("pointerdown", () => { clearTimeout(ui.releaseTimer); ui.pressedAt = performance.now(); }, true);
// On a touch screen the click comes in its own task after the release.
document.addEventListener("pointerup", () => releasePress(PRESS_CLICK_WAIT_MS), true);
document.addEventListener("pointercancel", () => releasePress(0), true);
document.addEventListener("click", () => releasePress(0), true);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (ui.state) writeStored(SEEN_KEY, ui.state.now);
  } else {
    ui.seenBefore = readStored(SEEN_KEY, ui.seenBefore);
    ui.order = null; // Fela was away; the queue may take the current order.
    refresh();
  }
});

window.addEventListener("pagehide", () => {
  if (ui.state) writeStored(SEEN_KEY, ui.state.now);
});

// A phone's one-row action bar and the touch wording follow the screen as it changes.
for (const query of [PHONE, TOUCH]) query.addEventListener("change", () => render(false));

let resizeFrame = 0;
window.addEventListener("resize", () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(markClippedCalls);
});

document.getElementById("update").addEventListener("click", update);
document.getElementById("feedback-mode").addEventListener("click", () => { if (ui.picking) stopPicking(); else startPicking(); });

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
