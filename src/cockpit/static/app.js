"use strict";

// Cockpit's page: polls /api/state and renders it. Every text field goes in with
// textContent; only the server's *_html fields (Markdown rendered without raw
// HTML, links allowlisted) use innerHTML.

const POLL_MS = 5000;
const RERENDER_MS = 60000;
const QUEUE_TOP = 6;
const SESSIONS_TOP = 10;
const TOAST_MS = 8000;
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
  seenBefore: readStored(SEEN_KEY, null),
  pendingRender: false,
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
  // Steps Fela just closed (done, dismissed, snoozed): off the page at once, before the server
  // confirms. Each maps to when the server confirmed (performance.now()), null until then.
  leaving: new Map(),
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
    // A state asked for after the server confirmed a close no longer has that step.
    for (const [id, confirmed] of ui.leaving) if (confirmed !== null && confirmed < asked) ui.leaving.delete(id);
    const { now, ...rest } = state;
    const fingerprint = JSON.stringify(rest);
    const changed = fingerprint !== ui.fingerprint;
    ui.state = state;
    ui.fingerprint = fingerprint;
    ui.lastOk = new Date();
    ui.error = "";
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

// Actions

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

// These take the step off the page at once and show the Undo toast; if the
// server refuses, the step comes back with the error. Unsnooze (until: null) is not one.
const LEAVING_ACTIONS = new Set(["done", "dismiss", "snooze"]);

function act(step, action, body = {}) {
  const key = `act:${step.id}`;
  const leaves = LEAVING_ACTIONS.has(action) && body.until !== null && !ui.busy.has(key);
  // The queue order with the step still in it, for when it comes back.
  const order = ui.order;
  if (leaves) { ui.leaving.set(step.id, null); render(false); }
  const acting = run(key, async () => {
    try {
      await api("POST", `/api/steps/${step.id}/${action}`, body);
    } catch (error) {
      if (leaves) { ui.leaving.delete(step.id); ui.order = order; render(false); }
      throw error;
    }
    if (leaves) ui.leaving.set(step.id, performance.now());
  }, () => {
    if (ORDER_ACTIONS.has(action)) ui.order = null;
    if (!leaves) actToast(step, action, body, acting);
  });
  if (leaves) actToast(step, action, body, acting);
  return acting;
}

// Reopen and unsnooze only undo, so they say nothing. Undo waits for the action it undoes.
function actToast(step, action, body, acting) {
  if (!(action in ACTION_TOASTS) || (action === "snooze" && body.until === null)) return;
  const [verb, undo] = ACTION_TOASTS[action];
  toast(`${verb}: ${plainText(step.ask_html)}`, false, { label: "Undo", run: () => acting.then(() => undo(step)) });
}

// The words of the server's rendered Markdown, for places that show plain text.
function plainText(html) {
  return h("span", { html }).textContent;
}

function patchItem(item, fields, message) {
  return run(`item:${item.id}`, () => api("PATCH", `/api/items/${item.id}`, fields), () => {
    if (message) toast(message.text, false, message.undo);
  });
}

function sendMessage(key, target) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write a message first", true); return; }
  return run(key, () => api("POST", "/api/messages", { text, target }), () => {
    clearDraft(key, sent);
    toast("Message queued; it shows under Messages once delivered");
    setTimeout(refresh, 2500);
  });
}

// `where`: {session_id} or {new_cwd}, as the composer's target shows it.
function handOffStep(key, step, where) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write what the agent should do first", true); return; }
  return run(key, () => api("POST", `/api/steps/${step.id}/hand-off`, { text, ...where }), () => {
    clearDraft(key, sent);
    toast(`With the agent until it closes or returns it: ${plainText(step.ask_html)}`, false,
      { label: "Take back", run: () => act(step, "return") });
    setTimeout(refresh, 2500);
  });
}

function sendFeedback(key, body) {
  const sent = ui.drafts.get(key) || "";
  const text = sent.trim();
  if (!text) { toast("Write the feedback first", true); return; }
  return run(key, () => api("POST", "/api/feedback", { text, ...body }), () => {
    clearDraft(key, sent);
    if (!ui.drafts.has(key)) ui.expanded.delete(key);
    toast("Feedback saved; Cockpit wakes the sweeper to read it within minutes");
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
    h("span", { text: "Feedback mode: click the part of the page your feedback is about." }),
    h("button", { class: "button small ghost", type: "button", onclick: stopPicking }, "Stop (Esc)"));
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

function sendPick() {
  const { target, quote, step_id, item_id } = ui.pick;
  const sending = sendFeedback(PICK_KEY, { target, quote, step_id, item_id });
  if (!sending) return; // nothing written yet; sendFeedback said so
  sending.then(() => { if (!ui.drafts.has(PICK_KEY)) closePick(); });
}

function renderPick() {
  const box = document.getElementById("pick-box");
  const pick = ui.pick;
  if (!pick) { box.hidden = true; box.replaceChildren(); return; }
  const area = draftArea(PICK_KEY, "What should change here? (Ctrl+Enter sends)", 3, "");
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
      h("button", { class: "button primary", type: "button", onclick: sendPick }, "Send feedback"),
      h("button", { class: "button ghost", type: "button", title: "Comment on the part around this one", onclick: widen }, "Wider"),
      h("button", { class: "button ghost", type: "button", onclick: startPicking }, "Pick again"),
      h("button", { class: "button ghost", type: "button", onclick: closePick }, "Close")));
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
  for (const chip of step.rank_chips) {
    if (chip.endsWith("week's goal")) continue;
    chips.push(h("span", { class: chip === "high priority" ? "chip priority" : "chip live", text: chip }));
  }
  if (step.nudge > 0) chips.push(h("span", { class: "chip", text: "you raised this" }));
  if (step.nudge < 0) chips.push(h("span", { class: "chip", text: "you lowered this" }));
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
    }, text, hint && h("span", { class: "when", text: hint })))),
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
// `handOff`: the step a "Send and hand off" button hands to the agent, or null for no such button.
function composer(key, { session, context, project, placeholder, handOff }) {
  const state = ui.state;
  const options = [];
  if (session) options.push([`session:${session.session_id}`, sessionOption(session)]);
  const stored = ui.choices.get(key);
  if (stored && stored.startsWith("session:") && ui.drafts.get(key) && !options.some(([value]) => value === stored)) {
    const sessionId = stored.slice("session:".length);
    const known = sessionMap(state).get(sessionId);
    options.push([stored, `${known ? sessionOption(known) : sessionLabel(null, sessionId)} · where you started this draft`]);
  }
  for (const checkout of state.checkouts) {
    options.push([`new:${checkout}`, `New session in ${checkout.split("/").pop()}`]);
  }
  if (!options.length) return h("p", { class: "note", text: "No session to write to and no checkout to start one in." });
  const fallback = session ? `session:${session.session_id}` : `new:${defaultCheckout(project, state.checkouts)}`;
  const choice = options.some(([value]) => value === stored) ? stored : fallback;
  const select = h("select", { "data-key": `${key}:to`, onchange: () => ui.choices.set(key, select.value) },
    options.map(([value, label]) => h("option", { value, selected: value === choice }, label)));
  const area = draftArea(key, placeholder, 2, "");
  area.addEventListener("input", () => ui.choices.set(key, select.value));
  const where = () => {
    const picked = select.value;
    return picked.startsWith("session:")
      ? { session_id: picked.slice("session:".length) }
      : { new_cwd: picked.slice("new:".length) };
  };
  const send = () => sendMessage(key, { ...context, ...where() });
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
  });
  return h("div", { class: "composer" },
    h("div", { class: "composer-target" }, h("span", { text: "To" }), session && stateDot(session.alive ? "working" : session.state), select),
    area,
    h("div", { class: "composer-foot" },
      h("span", { class: "meta", text: "Arrives as “Message from Fela via Cockpit”" }),
      handOff && h("button", {
        class: "button", type: "button", disabled: ui.busy.has(key),
        title: "Send this to the agent and take the step out of your queue until the agent closes or returns it",
        onclick: () => handOffStep(key, handOff, where()),
      }, "Send and hand off"),
      h("button", { class: "button primary", type: "button", disabled: ui.busy.has(key), onclick: send }, "Send")));
}

function feedbackBox(key, body, placeholder) {
  return h("div", { class: "feedback-box composer" },
    draftArea(key, placeholder, 2, ""),
    h("div", { class: "composer-foot" },
      h("span", { class: "meta", text: "The sweeper reads it within minutes" }),
      h("button", { class: "button", type: "button", onclick: () => toggle(key) }, "Cancel"),
      h("button", { class: "button primary", type: "button", disabled: ui.busy.has(key), onclick: () => sendFeedback(key, body) }, "Send feedback")));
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
          h("button", { class: "button small ghost", type: "button", onclick: () => copy(step.draft) }, "Copy")),
        h("div", { class: "prose", html: step.draft_html }))
    : null;
  // An expanded queue row already shows the ask and the item title in its head.
  return [
    h("div", { class: "step-context" },
      isNext && h("span", { class: "item-title", text: item.title }),
      item.project && h("span", { text: item.project }),
      stageChip(item.stage),
      goalChip(item, state),
      blocksChip(item),
      pinned && h("span", { class: "chip pin", text: pinLabel(step) }),
      isNext && isTop(step, state) && checkedMark(step, state)),
    isNext && h("h1", { class: "ask", html: step.ask_html }),
    step.why && h("p", { class: "why", text: step.why }),
    h("div", { class: "chips" }, reasonChips(step)),
    step.body_html && h("div", { class: "prose body", html: step.body_html }),
    step.details.length > 0 && h("div", { class: "details" }, step.details.map((detail, index) =>
      disclosure(`${key}:detail:${index}`, "more", detail.title, h("div", { class: "prose", html: detail.body_html }), false))),
    draft,
    linkList(item.links),
    h("div", { class: "actions" },
      h("button", { class: "button primary", type: "button", title: isNext ? "Done (d)" : "Done", onclick: () => act(step, "done") }, "Done"),
      h("button", { class: "button", type: "button", title: isNext ? "Not needed (x)" : "Not needed", onclick: () => act(step, "dismiss") }, "Dismiss"),
      menu(`menu:snooze:${step.id}`, "Snooze ▾", snoozeTimes().map(([label, date]) =>
        [label, when(date), () => act(step, "snooze", { until: isoUtc(date) })])),
      pinned
        ? [
            h("button", { class: "button on", type: "button", title: "Back to ranked order", onclick: () => act(step, "unpin") }, "Unpin"),
            h("button", { class: "button ghost", type: "button", title: "Move up among pinned", onclick: () => act(step, "move", { direction: "up" }) }, "↑"),
            h("button", { class: "button ghost", type: "button", title: "Move down among pinned", onclick: () => act(step, "move", { direction: "down" }) }, "↓"),
          ]
        : h("button", { class: "button", type: "button", title: "Keep this at the top", onclick: () => act(step, "pin") }, "Pin"),
      h("button", { class: "button ghost", type: "button", title: "Rank this step higher", disabled: step.nudge >= 30, onclick: () => act(step, "raise") }, "Raise"),
      h("button", { class: "button ghost", type: "button", title: "Rank this step lower", disabled: step.nudge <= -30, onclick: () => act(step, "lower") }, "Lower"),
      h("span", { class: "spacer" }),
      h("button", { class: `button ghost${ui.expanded.has(feedbackKey) ? " on" : ""}`, type: "button", onclick: () => toggle(feedbackKey) }, "Feedback")),
    ui.expanded.has(feedbackKey) && feedbackBox(feedbackKey, { step_id: step.id, target: "", quote: "" }, "What should Cockpit do differently with steps like this one?"),
    composer(replyKey, {
      session: step.target,
      context: { item_id: item.id, step_id: step.id },
      project: item.project,
      placeholder: step.target
        ? "Answer the agent, or tell it what to do and hand the step off… (Ctrl+Enter sends)"
        : "No session on this yet: sending starts one… (Ctrl+Enter sends)",
      handOff: step,
    }),
    h("div", { class: "meta" },
      step.prepared_by && [`Prepared by ${actorWords(step.prepared_by)} `, h("span", { "data-time": step.prepared_at, text: ago(step.prepared_at) }), " · "],
      h("span", { title: rankTitle(step), text: `rank ${Math.round(step.rank)}` })),
    isNext && h("div", { class: "keys" },
      h("kbd", { text: "d" }), " done · ", h("kbd", { text: "x" }), " dismiss · ",
      h("kbd", { text: "z" }), " snooze 1 h · ", h("kbd", { text: "r" }), " reply · ", h("kbd", { text: "u" }), " update"),
  ];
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
function renderCounts(state) {
  const counts = state.counts;
  const you = h("span", { class: counts.waiting_on_fela ? "count you" : "count you none" }, h("b", { text: counts.waiting_on_fela }), " for you",
    state.oldest_waiting_minutes !== null && h("span", { class: "oldest", text: ` · oldest ${span(state.oldest_waiting_minutes)}` }));
  const chips = [you];
  const add = (value, words, cls, target) => {
    if (!value) return;
    const onclick = () => document.getElementById(target).scrollIntoView({ behavior: "smooth" });
    chips.push(h("span", { class: `count ${cls}`, onclick }, h("b", { text: value }), ` ${words}`));
  };
  // Failures first: when the header runs out of room, the quiet counts at the end are the ones cut.
  add(counts.blocked, counts.blocked === 1 ? "tool call blocked" : "tool calls blocked", "fail", "blocked");
  add(counts.failed_messages, counts.failed_messages === 1 ? "message failed" : "messages failed", "fail", "messages");
  add(counts.sessions_waiting, counts.sessions_waiting === 1 ? "session waiting" : "sessions waiting", "minor", "waiting");
  add(counts.ready_next, "ready next", "minor", "queue");
  add(counts.with_agents, "with agents", "minor", "queue");
  add(counts.agents_working, counts.agents_working === 1 ? "agent working" : "agents working", "minor working", "sessions");
  fill("counts", chips);
}

// The last full sweep, as [words, hover text, failed].
function sweepWords(state) {
  const sweep = state.last_sweep;
  if (state.sweep_running) return [`Sweeping since ${clock(sweep.started_at)}`, `Started by ${actorWords(sweep.by)}`, false];
  if (sweep && sweep.error) return [`Sweep failed ${ago(sweep.finished_at)}`, sweep.error, true];
  if (sweep && sweep.finished_at) return [`Swept ${ago(sweep.finished_at)}`, sweep.summary || "", false];
  if (sweep) return ["Sweep stopped without finishing", `Started ${clock(sweep.started_at)} by ${actorWords(sweep.by)}`, true];
  return ["No sweep yet", "", false];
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

function renderSweep(state) {
  const [words, title, failed] = sweepWords(state);
  const starting = ui.busy.has("update");
  const blocked = starting || state.sweep_running || Boolean(state.checking);
  const sweepMenu = menu("menu:sweep", words, [
    ["Full sweep now", "collect, prepare and rank everything", fullSweep],
  ]);
  const summary = sweepMenu.querySelector("summary");
  summary.className = `sweep-summary${failed ? " fail" : ""}`;
  summary.title = title;
  if (!state.sweep_running && state.last_sweep && state.last_sweep.finished_at) summary.dataset.time = state.last_sweep.finished_at;
  sweepMenu.querySelector(".menu-list button").disabled = blocked;
  fill("sweep-status", sweepMenu);

  const top = state.queue.slice(0, state.check_top);
  const checks = top.map((step) => step.checked_at).filter(Boolean).sort();
  let sub;
  if (starting) sub = "starting…";
  else if (state.sweep_running) sub = "sweeping…";
  else if (state.checking) sub = "checking…";
  else if (!top.length) sub = words.toLowerCase();
  else if (checks.length < top.length) sub = "not checked yet";
  else sub = `checked ${ago(checks[0])}`;
  const button = document.getElementById("update");
  button.disabled = blocked;
  button.classList.toggle("busy", blocked);
  document.getElementById("update-sub").textContent = sub;
  // Phones show only the age next to the icon, e.g. "3 min".
  document.getElementById("update-sub").dataset.short = !blocked && top.length && checks.length === top.length
    ? ago(checks[0]).replace(/ ago$/, "").replace("just now", "now") : "";
  button.title = [
    top.length
      ? `Checks whether the top ${top.length === 1 ? "step is" : `${top.length} steps are`} still valid (u). This also runs by itself every ${state.check_every_minutes} min while this page is open.`
      : "Your queue is empty: Update runs a full sweep (u).",
    ...top.map((step, index) => `${index + 1}. ${clip(plainText(step.ask_html), 60)}: ${checkedTitle(step)}`),
  ].join("\n");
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
  fill("next",
    sectionHead("Next up", ui.orderChanged && h("span", { class: "hint" },
      "The order changed since you looked · ",
      h("button", { class: "link-button", type: "button", onclick: () => { ui.order = null; render(false); } }, "re-sort"))),
    h("article", { class: "card next-card", "data-step": step.id }, stepBody(step, state, true)));
}

// group: "queue" (Fela's places), "ready" (ready next, waiting for a place) or "snoozed".
function queueRow(step, state, group) {
  const key = `step:${step.id}`;
  const snoozed = group === "snoozed";
  const age = { queue: ago(step.queued_at), ready: `ready ${ago(step.created_at)}`, snoozed: "" }[group];
  const open = ui.expanded.has(key);
  const firstReason = step.reasons[0];
  return h("div", { class: `row${open ? " open" : ""}${step.item.priority === "high" ? " high" : ""}`, "data-step": step.id },
    h("div", { class: "row-head", onclick: (event) => { if (!event.target.closest("a")) toggle(key); } },
      h("span", { class: "rank", title: rankTitle(step), text: Math.round(step.rank) }),
      h("div", { class: "row-main" },
        h("span", { class: "row-title", html: step.ask_html }),
        h("div", { class: "row-line2" }, h("span", { class: "row-sub", text: step.item.title }))),
      h("div", { class: "row-side" },
        isNew(step) && h("span", { class: "chip new", text: "new" }),
        step.pin !== null && h("span", { class: "chip pin", text: step.pin_position === null ? "pinned" : `#${step.pin_position}` }),
        firstReason && h("span", { class: "chip", text: firstReason }),
        group === "queue" && isTop(step, state) && checkedMark(step, state),
        snoozed
          ? h("span", { class: "row-age", "data-time": step.snoozed_until, text: `until ${when(new Date(step.snoozed_until))}` })
          : h("span", { class: "row-age", "data-time": group === "queue" ? step.queued_at : step.created_at, text: age }))),
    open && h("div", { class: "row-body" }, h("div", { class: "step-full" },
      snoozed && h("div", { class: "actions" },
        h("button", { class: "button", type: "button", onclick: () => act(step, "snooze", { until: null }) }, "Unsnooze")),
      stepBody(step, state, false))));
}

function closedRecently(state) {
  const { steps, items } = state.closed_recently;
  if (!steps.length && !items.length) return null;
  const stepRows = steps.map((step) => h("li", {},
    h("div", { class: "closed-main" },
      h("span", { class: "row-title", html: step.ask_html }),
      h("span", { class: "row-sub", "data-time": step.closed_at, text: `${step.item_title} · ${step.status} by ${actorWords(step.updated_by)} ${ago(step.closed_at)}` })),
    h("button", { class: "button small", type: "button", disabled: ui.busy.has(`act:${step.id}`), onclick: () => act(step, "reopen") }, "Reopen")));
  const itemRows = items.map((item) => h("li", {},
    h("div", { class: "closed-main" },
      h("span", { class: "row-title", text: item.title }),
      h("span", { class: "row-sub", "data-time": item.updated_at, text: `archived by ${actorWords(item.updated_by)} ${ago(item.updated_at)}` })),
    h("button", { class: "button small", type: "button", disabled: ui.busy.has(`item:${item.id}`), onclick: () => patchItem(item, { archived: false }) }, "Unarchive")));
  return disclosure("closed", "group", ["Closed in the last day", h("span", { class: "group-count", text: steps.length + items.length })],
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
        h("span", { class: "row-sub", "data-time": handoff.created_at, text: `${step.item.title} · with ${to}, handed off ${ago(handoff.created_at)}` }),
        failed
          ? h("span", { class: "row-sub fail-text", text: `Your message did not arrive (retry it under Messages): ${handoff.detail}` })
          : h("span", { class: "row-sub", text: `You wrote: ${clip(handoff.text, 160)}` })),
      h("button", {
        class: "button small", type: "button", title: "Back to your queue, or ready next when your four places are full",
        disabled: ui.busy.has(`act:${step.id}`), onclick: () => act(step, "return"),
      }, "Take back"));
  });
  return disclosure("with-agents", "group", ["With agents", h("span", { class: "group-count", text: steps.length })],
    h("div", {},
      h("p", { class: "hint group-hint", text: "Steps you handed off. Each comes back when its agent closes or returns it." }),
      h("ul", { class: "closed-list" }, rows)), false);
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
    ? disclosure("ready-next", "group", ["Ready next", h("span", { class: "group-count", text: state.ready_next.length })],
        h("div", {},
          h("p", { class: "hint group-hint", text: "Prepared and waiting for one of your four places; the strongest moves up when one frees. Pin one to see it now." }),
          h("div", { class: "list" }, state.ready_next.map((step) => queueRow(step, state, "ready")))), false)
    : null;
  const snoozed = state.snoozed.length
    ? disclosure("snoozed", "group", [`Snoozed`, h("span", { class: "group-count", text: state.snoozed.length })],
        h("div", { class: "list" }, state.snoozed.map((step) => queueRow(step, state, "snoozed"))), false)
    : null;
  fill("queue", sectionHead("Then", h("span", { class: "hint", text: rest.length ? `${rest.length} more for you` : "" })), list, ready, snoozed, handed, closed);
}

function renderWaiting(state) {
  const sessions = state.waiting_sessions;
  if (!sessions.length) { fill("waiting"); return; }
  fill("waiting",
    sectionHead("Sessions waiting, not prepared yet", h("span", { class: "hint", text: "A sweep turns these into steps; you can answer directly." })),
    h("div", { class: "waiting-grid" }, sessions.map((session) => {
      const key = `msg:session:${session.session_id}`;
      const replying = ui.expanded.has(key);
      return h("div", { class: "card session-card", "data-session": session.session_id },
        h("div", { class: "name" }, stateDot("blocked"), h("span", { text: sessionLabel(session, session.session_id) }),
          h("span", { class: "meta", "data-time": session.updated_at, text: `${(session.cwd || "").split("/").pop()} · ${ago(session.updated_at)}` })),
        h("div", { class: "needs", text: session.needs || session.detail || "Waiting for input" }),
        session.last_message_html && disclosure(`last:${session.session_id}`, "more", "Its last message",
          h("div", { class: "prose", html: session.last_message_html }), false),
        linkList(session.links),
        replying
          ? composer(key, { session, context: {}, project: null, placeholder: "Answer this session… (Ctrl+Enter sends)", handOff: null })
          : h("div", { class: "actions" }, h("button", { class: "button", type: "button", onclick: () => toggle(key) }, "Reply")));
    })));
}

// Tool calls Fela's permission hooks reported (PERM-1): a session's dialog
// waiting for an answer, or a call auto mode blocked. A waiting dialog can be
// allowed once; a blocked call runs again only under a rule, so allowing it
// adds one to the settings file and Cockpit tells the session to retry. The
// rule box starts with a narrow suggestion, kept per request and list as a draft.

function requestKind(request) {
  return request.kind === "asked"
    ? "Waiting for your permission"
    : `Blocked by auto mode${request.count > 1 ? ` ×${request.count}` : ""}`;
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
  return ui.drafts.has(key) ? ui.drafts.get(key) : (list === "allow" ? request.suggested_rule : request.suggested_sentence);
}

function answerRequest(request, action, body, success) {
  return run(`perm:req:${request.id}`, () => api("POST", `/api/permissions/requests/${request.id}/${action}`, body), () => {
    if (ui.permissions && ui.permissions !== "loading") loadPermissions();
    success();
  });
}

function allowWithRule(request) {
  const list = ruleListOf(request);
  const key = ruleDraftKey(request, list);
  const sent = ruleDraft(request, list);
  const rule = (sent || "").trim();
  if (!rule) { toast(`Write the ${RULE_LISTS[list].name} first`, true); return; }
  answerRequest(request, "allow", { rule, list }, () => {
    clearDraft(key, sent);
    const then = request.kind === "denied" ? "; the session is told to retry" : "";
    toast(`Allowed and added the ${RULE_LISTS[list].name}${then}`, false, {
      label: "Remove rule",
      run: () => removeRule(list, rule),
    });
  });
}

function blockedRow(request, sessions) {
  const session = sessions.get(request.session_id);
  const asked = request.kind === "asked";
  const list = ruleListOf(request);
  const key = ruleDraftKey(request, list);
  const busy = ui.busy.has(`perm:req:${request.id}`);
  const select = h("select", {
    "data-key": `perm:req:${request.id}:list`,
    onchange: () => { ui.choices.set(`perm:req:${request.id}`, select.value); render(false); },
  }, Object.entries(RULE_LISTS).map(([value, { name }]) => h("option", { value, selected: value === list }, name)));
  const box = list === "allow"
    ? h("input", { class: "field", type: "text", "data-key": key, spellcheck: "false", placeholder: RULE_LISTS.allow.placeholder })
    : h("textarea", { class: "field", rows: 2, "data-key": key, placeholder: RULE_LISTS.auto.placeholder });
  box.value = ruleDraft(request, list);
  box.addEventListener("input", () => { ui.drafts.set(key, box.value); saveDrafts(); });
  const buttons = asked
    ? [
        h("button", { class: "button primary", type: "button", disabled: busy, title: "Let this one call run; the session's dialog closes",
          onclick: () => answerRequest(request, "allow", { rule: null, list: null }, () => toast(`Allowed once: ${clip(request.summary, 80)}`)) }, "Allow once"),
        h("button", { class: "button", type: "button", disabled: busy, title: "Let this call run and add the rule, so matching calls run without asking",
          onclick: () => allowWithRule(request) }, "Allow and add rule"),
        h("button", { class: "button ghost", type: "button", disabled: busy, title: "Refuse the call; the session is told you denied it",
          onclick: () => answerRequest(request, "deny", undefined, () => toast(`Denied: ${clip(request.summary, 80)}`)) }, "Deny"),
      ]
    : [
        h("button", { class: "button primary", type: "button", disabled: busy, title: "Add the rule, then tell the session to retry the call",
          onclick: () => allowWithRule(request) }, "Add rule and retry"),
        h("button", { class: "button ghost", type: "button", disabled: busy, title: "Leave it blocked and take it off this list",
          onclick: () => answerRequest(request, "dismiss", undefined, () => toast(`Dismissed: ${clip(request.summary, 80)}`)) }, "Dismiss"),
      ];
  return h("div", { class: `card blocked-card ${request.kind}`, "data-session": request.session_id },
    h("div", { class: "name" },
      stateDot(asked ? "blocked" : "failed"),
      h("span", { text: requestKind(request) }),
      h("span", { class: "meta", "data-time": request.last_at, text: `${sessionLabel(session, request.session_id)} · ${request.cwd.split("/").pop() || request.cwd} · ${ago(request.last_at)}` })),
    h("pre", { class: "call", text: request.summary }),
    request.reason && h("p", { class: "note", text: `Auto mode's reason: ${request.reason}` }),
    h("div", { class: "rule-draft" }, select, box),
    h("p", { class: "rule-note", text: list === "allow"
      ? "A tool rule lets every matching call run without asking and skips the auto-mode check."
      : "An auto-mode sentence tells the auto-mode check what is fine; it still judges each call." }),
    h("div", { class: "actions" }, buttons,
      h("span", { class: "spacer" }),
      h("span", { class: "meta", text: asked ? "The session's own dialog stays open; the first answer counts." : "" })));
}

function renderBlocked(state) {
  const requests = state.permission_requests;
  if (!requests.length) { fill("blocked"); return; }
  const sessions = sessionMap(state);
  fill("blocked",
    sectionHead("Blocked and waiting", h("span", { class: "hint", text: "Tool calls your sessions need permission for." })),
    h("div", { class: "blocked-list" }, requests.map((request) => blockedRow(request, sessions))));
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
  const head = h("div", { class: "row-head", onclick: () => toggle(key) },
    h("div", { class: "row-main" },
      h("span", { class: "row-title", text: item.title }),
      (tags.length > 0 || item.summary) && h("div", { class: "row-line2" },
        tags,
        item.summary && h("span", { class: "row-sub", text: item.summary }))),
    h("div", { class: "row-side" },
      item.open_steps > 0 && h("span", { class: "chip high", text: `${item.open_steps} for you` }),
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
    run(`item:${item.id}`, () => api("PATCH", `/api/items/${item.id}`, { blocks: sent.trim() }), () => clearDraft(blocksKey, sent));
  });
  // A select gives up focus once Fela has chosen, so the redraw after the change can update the row.
  const choose = (select, fields) => { select.blur(); patchItem(item, fields); };
  const goal = h("select", { "data-key": `goal-of:${item.id}`, onchange: () => choose(goal, { goal_id: goal.value ? Number(goal.value) : null }) },
    h("option", { value: "", selected: item.goal_id === null }, "No goal"),
    goals.map(([id, text]) => h("option", { value: id, selected: id === item.goal_id }, clip(text, 60))));
  const stage = h("select", { "data-key": `stage-of:${item.id}`, onchange: () => choose(stage, { stage: stage.value || null }) },
    h("option", { value: "", selected: item.stage === null }, "—"),
    Object.entries(STAGE_LABELS).map(([value, label]) => h("option", { value, selected: value === item.stage }, label)));
  return h("div", { class: `row open${item.priority === "high" ? " high" : ""}`, "data-item": item.id }, head,
    h("div", { class: "row-body" },
      h("div", { class: "step-context" }, item.project && h("span", { text: item.project }),
        h("span", { class: "meta", "data-time": item.updated_at, text: `${item.key} · updated by ${actorWords(item.updated_by)} ${ago(item.updated_at)}` })),
      linkList(item.links),
      linked.length > 0 && h("div", { class: "session-list" }, linked.map(([sessionId, session]) =>
        h("span", {}, stateDot(session ? session.state : "stopped"), sessionLabel(session, sessionId),
          h("span", { class: "meta", text: session ? `${session.state}${session.detail ? ` · ${clip(session.detail, 80)}` : ""}` : "not running" })))),
      h("div", { class: "item-controls" },
        h("label", { text: "Priority" }),
        h("div", { class: "seg" }, ["high", "normal", "low"].map((value) =>
          h("button", { type: "button", class: item.priority === value ? "on" : "", onclick: () => patchItem(item, { priority: value }) },
            value[0].toUpperCase() + value.slice(1)))),
        h("label", { text: "Goal" }), goal,
        h("label", { text: "Stage" }), stage,
        h("label", { text: "Blocks" }), blocks),
      h("div", { class: "actions" },
        h("button", { class: "button ghost", type: "button", onclick: () => patchItem(item, { archived: true }, {
          text: `Archived: ${item.title}`,
          undo: { label: "Undo", run: () => patchItem(item, { archived: false }) },
        }) }, "Archive")),
      composer(`msg:item:${item.id}`, {
        session: primary ? {
          session_id: primary[0],
          name: primary[1] ? primary[1].name : "",
          state: primary[1] ? primary[1].state : "unknown",
          alive: primary[1] ? primary[1].alive : false,
        } : null,
        context: { item_id: item.id },
        project: item.project,
        placeholder: primary
          ? "Write to the agent… (Ctrl+Enter sends)"
          : "No session on this yet: sending starts one… (Ctrl+Enter sends)",
        handOff: null,
      })));
}

function renderWork(state) {
  const sessions = sessionMap(state);
  const add = h("input", { class: "field", "data-key": "add-task", placeholder: "Add a task…", value: ui.drafts.get("add-task") || "" });
  add.addEventListener("input", () => ui.drafts.set("add-task", add.value));
  add.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !add.value.trim()) return;
    const sent = add.value;
    const title = sent.trim();
    run("add-task", () => api("PUT", "/api/items", { key: `note:${Date.now().toString(36)}`, title }), () => {
      clearDraft("add-task", sent);
      toast(`Added: ${title}`);
    });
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
  const save = (goals) => {
    const sent = [...ui.drafts].filter(([key]) => key.startsWith("goal:"));
    return run("goals", () => api("PUT", `/api/goals/${week.week}`, { goals }), () => {
      for (const [key, text] of sent) clearDraft(key, text);
    });
  };
  const current = () => week.goals.map((goal) => ({ id: goal.id, text: (ui.drafts.get(`goal:${goal.id}`) ?? goal.text).trim() }));
  const rows = week.goals.map((goal) => {
    const input = h("input", { class: "field", "data-key": `goal:${goal.id}`, value: ui.drafts.get(`goal:${goal.id}`) ?? goal.text });
    input.addEventListener("input", () => ui.drafts.set(`goal:${goal.id}`, input.value));
    input.addEventListener("change", () => { if (input.isConnected) save(current().filter((entry) => entry.text)); });
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") input.blur(); });
    const count = counts.get(goal.id) || 0;
    return h("li", {}, input,
      h("span", { class: "goal-count", text: count ? `${count} item${count === 1 ? "" : "s"}` : "" }),
      h("button", { class: "button small ghost", type: "button", title: "Remove this goal", onclick: () => save(current().filter((entry) => entry.id !== goal.id)) }, "×"));
  });
  const adder = h("input", { class: "field", "data-key": "goal:new", placeholder: week.goals.length ? "Add a goal…" : "What must happen this week?", value: ui.drafts.get("goal:new") || "" });
  adder.addEventListener("input", () => ui.drafts.set("goal:new", adder.value));
  adder.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && adder.value.trim()) save([...current().filter((entry) => entry.text), { text: adder.value.trim() }]);
  });
  const last = state.goals.last_week;
  fill("goals",
    sectionHead("Goals", h("span", { class: "hint", text: `week ${week.week.split("-W")[1]}` })),
    h("ul", { class: "goal-list" }, rows, h("li", {}, adder)),
    last.goals.length > 0 && disclosure("last-week", "last-week", `Last week (${last.goals.length})`,
      h("ul", {}, last.goals.map((goal) => h("li", { text: goal.text }))), false));
}

function renderGuidance(state) {
  const key = "guidance";
  const dirty = () => ui.drafts.has(key) && ui.drafts.get(key) !== state.guidance;
  const area = draftArea(key, "e.g. Attractiveness work first this week. Slack replies to Cody before reviews.", 3, state.guidance);
  const marker = h("span", { class: "meta" });
  const save = () => {
    const sent = ui.drafts.get(key) ?? state.guidance;
    return run(key, () => api("PUT", "/api/guidance", { text: sent }), () => {
      clearDraft(key, sent);
      toast("Guidance saved; every sweep reads it");
    });
  };
  const button = h("button", { class: "button primary small", type: "button", onclick: save }, "Save");
  const mark = () => {
    marker.textContent = dirty() ? "Not saved" : "";
    button.disabled = !dirty() || ui.busy.has(key);
  };
  area.addEventListener("input", mark);
  mark();
  const feedbackKey = "fb:general";
  fill("guidance",
    sectionHead("How to prioritise"),
    h("p", { class: "note", text: "Standing instructions. Every sweep reads them before it ranks." }),
    area,
    h("div", { class: "panel-foot" }, marker, button),
    h("div", { class: "section-head" }, h("h2", { text: "Feedback" }),
      state.unread_feedback > 0 && h("span", { class: "hint", text: `${state.unread_feedback} not read by a sweep yet` })),
    draftArea(feedbackKey, "Anything Cockpit got wrong or should do differently", 2, ""),
    h("div", { class: "panel-foot" },
      h("button", { class: "link-button", type: "button", title: "Click any part of the page to comment on it", onclick: startPicking }, "Point at a part (f)"),
      h("span", { class: "meta" }),
      h("button", { class: "button small", type: "button", disabled: ui.busy.has(feedbackKey), onclick: () => sendFeedback(feedbackKey, { target: "", quote: "" }) }, "Send")));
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
            open && composer(key, { session, context: {}, project: null, placeholder: "Write to this session… (Ctrl+Enter sends)", handOff: null }));
        }))
      : h("p", { class: "note", text: "No sessions in the last day." }),
    sessions.length > SESSIONS_TOP && h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllSessions = !ui.showAllSessions; render(false); } },
      ui.showAllSessions ? "Show fewer" : `Show all ${sessions.length}`),
    disclosure("start-session", "more", "Start a new session",
      composer(newKey, { session: null, context: {}, project: null, placeholder: "What should the new session do? (Ctrl+Enter starts it)", handOff: null }), false));
}

function renderMessages(state) {
  const sessions = sessionMap(state);
  const target = (message) => {
    if (message.session_id) return sessionLabel(sessions.get(message.session_id), message.session_id);
    return message.new_name ? `new: ${message.new_name}` : "new session";
  };
  fill("messages",
    sectionHead("Messages"),
    state.messages.length
      ? h("ul", { class: "side-list" }, state.messages.map((message) => h("li", { class: `msg ${message.state}` },
          h("div", { class: "msg-head" },
            h("span", { class: `state ${message.state}`, text: message.state }),
            h("span", { class: "to", text: `→ ${target(message)}` }),
            message.author !== "fela" && h("span", { text: `from ${actorWords(message.author)}` }),
            h("span", { class: "row-age", "data-time": message.created_at, text: clock(message.created_at) })),
          h("div", { class: "msg-text", title: message.text, text: message.text }),
          message.detail && h("div", { class: "msg-detail", text: message.detail }),
          message.state === "failed" && h("div", {}, h("button", {
            class: "button small", type: "button", disabled: ui.busy.has(`retry:${message.id}`),
            onclick: () => run(`retry:${message.id}`, () => api("POST", `/api/messages/${message.id}/retry`), () => toast("Retrying")),
          }, "Retry")))))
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

function addRule(list) {
  const key = `perm:add:${list}`;
  const sent = (ui.drafts.get(key) || "").trim();
  if (!sent) { toast(`Write the ${RULE_LISTS[list].name} first`, true); return; }
  return run(key, async () => {
    const answer = await api("POST", "/api/permissions/rules", { list, rule: sent });
    ui.permissions = answer;
    clearDraft(key, ui.drafts.get(key));
    toast(answer.added ? `Added: ${answer.rule}` : `Already there: ${answer.rule}`);
  });
}

function removeRule(list, rule) {
  return run(`perm:remove:${list}:${rule}`, async () => {
    ui.permissions = await api("POST", "/api/permissions/rules/remove", { list, rule });
    toast(`Removed: ${rule}`, false, { label: "Undo", run: () => run(`perm:undo:${list}`, async () => {
      ui.permissions = await api("POST", "/api/permissions/rules", { list, rule });
    }) });
  });
}

function ruleList(list, rules) {
  if (!rules.length) return h("p", { class: "note", text: "None yet." });
  return h("ul", { class: "rule-list" }, rules.map((rule) => h("li", {},
    list === "allow" ? h("code", { text: rule }) : h("span", { text: rule }),
    h("button", { class: "link-button", type: "button", disabled: ui.busy.has(`perm:remove:${list}:${rule}`),
      onclick: () => removeRule(list, rule) }, "Remove"))));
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
    h("button", { class: "button small", type: "button", disabled: ui.busy.has(key), onclick: () => addRule(list) }, "Add"))];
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
  if (selection && !selection.isCollapsed && selection.toString().trim()) {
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
  const state = withoutLeaving(ui.state);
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
  ui.renderedAt = Date.now();
}

// The state as drawn: without the steps Fela just closed.
function withoutLeaving(state) {
  if (!ui.leaving.size) return state;
  const stays = (step) => !ui.leaving.has(step.id);
  return { ...state, queue: state.queue.filter(stays), ready_next: state.ready_next.filter(stays), snoozed: state.snoozed.filter(stays) };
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

document.getElementById("update").addEventListener("click", update);
document.getElementById("feedback-mode").addEventListener("click", () => { if (ui.picking) stopPicking(); else startPicking(); });

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
