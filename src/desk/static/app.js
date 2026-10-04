"use strict";

// Desk's page: polls /api/state and renders it. Every text field goes in with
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
  ["planning", "Planning"],
  ["done", "Done this week"],
];
const STAGE_LABELS = {
  planning: "planning", building: "building", review: "in review",
  dev: "on dev", staging: "on staging", prod: "in prod", done: "done",
};
// Fela's own actions that change the order; after one, the queue takes the server's order again.
const ORDER_ACTIONS = new Set(["done", "dismiss", "reopen", "pin", "unpin", "move", "raise", "lower", "snooze"]);
const SEEN_KEY = "desk.seenBefore";
const DRAFTS_KEY = "desk.drafts";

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
  refreshing: false,
  refreshAgain: false,
  toastTimer: null,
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
  const monday = new Date(now);
  monday.setDate(now.getDate() + (((8 - now.getDay()) % 7) || 7));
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
  if (!response.ok) throw new Error(data.detail || `Desk answered ${response.status}`);
  return data;
}

async function refresh() {
  if (ui.refreshing) { ui.refreshAgain = true; return; }
  ui.refreshing = true;
  try {
    const state = await api("GET", "/api/state");
    const { now, ...rest } = state;
    const fingerprint = JSON.stringify(rest);
    const changed = fingerprint !== ui.fingerprint;
    ui.state = state;
    ui.fingerprint = fingerprint;
    ui.lastOk = new Date();
    ui.error = "";
    if (changed || Date.now() - ui.renderedAt > RERENDER_MS || ui.pendingRender) safeRender();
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
    await refresh();
  }
}

// Actions

function act(step, action, body = {}) {
  return run(`act:${step.id}`, () => api("POST", `/api/steps/${step.id}/${action}`, body), () => {
    if (ORDER_ACTIONS.has(action)) ui.order = null;
    if (action === "done" || action === "dismiss" || action === "snooze") {
      const verb = { done: "Done", dismiss: "Dismissed", snooze: "Snoozed" }[action];
      const undo = action === "snooze"
        ? { label: "Undo", run: () => act(step, "snooze", { until: null }) }
        : { label: "Undo", run: () => act(step, "reopen") };
      toast(`${verb}: ${step.ask}`, false, undo);
    }
  });
}

function patchItem(item, fields, message) {
  return run(`item:${item.id}`, () => api("PATCH", `/api/items/${item.id}`, fields), () => {
    if (message) toast(message.text, false, message.undo);
  });
}

function sendMessage(key, target) {
  const text = (ui.drafts.get(key) || "").trim();
  if (!text) { toast("Write a message first", true); return; }
  return run(key, () => api("POST", "/api/messages", { text, target }), () => {
    ui.drafts.delete(key);
    saveDrafts();
    toast("Message queued; it shows under Messages once delivered");
    setTimeout(refresh, 2500);
  });
}

function sendFeedback(key, body) {
  const text = (ui.drafts.get(key) || "").trim();
  if (!text) { toast("Write the feedback first", true); return; }
  return run(key, () => api("POST", "/api/feedback", { text, ...body }), () => {
    ui.drafts.delete(key);
    ui.expanded.delete(key);
    saveDrafts();
    toast("Feedback saved; the next sweep reads it");
  });
}

function sweepNow() {
  return run("sweep", () => api("POST", "/api/sweeps/run"), () => toast("Started a sweep session"));
}

function toggle(key) {
  if (ui.expanded.has(key)) ui.expanded.delete(key); else ui.expanded.add(key);
  render();
}

// Toast

function toast(text, fail = false, action = null) {
  const el = document.getElementById("toast");
  el.replaceChildren(
    h("span", { text }),
    action && h("button", { type: "button", onclick: () => { hideToast(); action.run(); } }, action.label),
  );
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
  return Boolean(ui.seenBefore) && step.created_at > ui.seenBefore;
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
  for (const live of step.live_chips) chips.push(h("span", { class: "chip live", text: live }));
  if (step.nudge > 0) chips.push(h("span", { class: "chip", text: "you raised this" }));
  if (step.nudge < 0) chips.push(h("span", { class: "chip", text: "you lowered this" }));
  return chips;
}

function rankTitle(step) {
  const live = Math.round((step.rank - step.score - step.nudge) * 10) / 10;
  const parts = [`sweep score ${step.score}`];
  if (step.nudge) parts.push(`your nudge ${step.nudge > 0 ? "+" : ""}${step.nudge}`);
  if (live) parts.push(`recent activity +${live}`);
  return `Rank ${step.rank}: ${parts.join(", ")}`;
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

// The composer: one text box, the target shown and changeable.
// `session` is the resolved target ({session_id, name, state, alive}) or null;
// `target` is what the server receives for it; `itemId` lets a new session join the item.
function composer(key, { session, target, itemId, placeholder }) {
  const state = ui.state;
  const options = [];
  if (session) {
    const status = session.alive ? "live" : `${session.state}, Desk resumes it`;
    options.push(["session", `${sessionLabel(session, session.session_id)} · ${status}`]);
  }
  for (const checkout of state.checkouts) {
    options.push([`new:${checkout}`, `New session in ${checkout.split("/").pop()}`]);
  }
  if (!options.length) return h("p", { class: "note", text: "No session to write to and no checkout to start one in." });
  let choice = ui.choices.get(key);
  if (!options.some(([value]) => value === choice)) choice = options[0][0];
  const select = h("select", { "data-key": `${key}:to`, onchange: () => ui.choices.set(key, select.value) },
    options.map(([value, label]) => h("option", { value, selected: value === choice }, label)));
  const area = draftArea(key, placeholder || "Write to the agent… (Ctrl+Enter sends)", 2, "");
  const send = () => {
    const picked = select.value;
    const resolved = picked === "session"
      ? target
      : { ...(itemId === undefined ? {} : { item_id: itemId }), new_cwd: picked.slice(4) };
    sendMessage(key, resolved);
  };
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
  });
  return h("div", { class: "composer" },
    h("div", { class: "composer-target" }, h("span", { text: "To" }), session && stateDot(session.alive ? "working" : session.state), select),
    area,
    h("div", { class: "composer-foot" },
      h("span", { class: "meta", text: "Arrives as “Message from Fela via Desk”" }),
      h("button", { class: "button primary", type: "button", disabled: ui.busy.has(key), onclick: send }, "Send")));
}

function feedbackBox(key, body, placeholder) {
  return h("div", { class: "feedback-box composer" },
    draftArea(key, placeholder, 2, ""),
    h("div", { class: "composer-foot" },
      h("span", { class: "meta", text: "Read by the next sweep" }),
      h("button", { class: "button", type: "button", onclick: () => toggle(key) }, "Cancel"),
      h("button", { class: "button primary", type: "button", disabled: ui.busy.has(key), onclick: () => sendFeedback(key, body) }, "Send feedback")));
}

// Step card, used for Next up and for an expanded queue row.

function stepBody(step, state, isNext) {
  const item = step.item;
  const key = `step:${step.id}`;
  const feedbackKey = `fb:step:${step.id}`;
  const pinned = step.pin !== null;
  const draft = step.draft
    ? h("div", { class: "draft" },
        h("div", { class: "draft-head" }, h("span", { text: "Draft" }),
          h("button", { class: "button small ghost", type: "button", onclick: () => copy(step.draft) }, "Copy")),
        h("div", { class: "prose", html: step.draft_html }))
    : null;
  // An expanded queue row already shows the ask and the item title in its head.
  return [
    h("div", { class: "step-context" },
      item.priority === "high" && h("span", { class: "chip high", text: "High priority" }),
      isNext && h("span", { class: "item-title", text: item.title }),
      item.project && h("span", { text: item.project }),
      stageChip(item.stage),
      goalChip(item, state),
      blocksChip(item),
      pinned && h("span", { class: "chip pin", text: `Pinned #${step.pin}` })),
    isNext && h("h1", { class: "ask", text: step.ask }),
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
    ui.expanded.has(feedbackKey) && feedbackBox(feedbackKey, { step_id: step.id }, "What should Desk do differently with steps like this one?"),
    composer(`msg:step:${step.id}`, {
      session: step.target,
      target: { item_id: item.id, step_id: step.id },
      itemId: item.id,
      placeholder: "Answer the agent… (Ctrl+Enter sends)",
    }),
    h("div", { class: "meta" },
      `Prepared by ${actorWords(step.updated_by)} ${ago(step.updated_at)} · `,
      h("span", { title: rankTitle(step), text: `rank ${Math.round(step.rank)}` })),
    isNext && h("div", { class: "keys" },
      h("kbd", { text: "d" }), " done · ", h("kbd", { text: "x" }), " dismiss · ",
      h("kbd", { text: "z" }), " snooze 1 h · ", h("kbd", { text: "r" }), " reply"),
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
  const you = h("span", { class: "count you" }, h("b", { text: counts.waiting_on_fela }), " for you",
    state.oldest_waiting_minutes !== null && h("span", { class: "oldest", text: ` · oldest ${span(state.oldest_waiting_minutes)}` }));
  const chips = [you];
  const add = (value, words, cls, target) => {
    if (!value) return;
    const onclick = () => document.getElementById(target).scrollIntoView({ behavior: "smooth" });
    chips.push(h("span", { class: `count ${cls}`, onclick }, h("b", { text: value }), ` ${words}`));
  };
  add(counts.sessions_waiting, counts.sessions_waiting === 1 ? "session waiting" : "sessions waiting", "minor", "waiting");
  add(counts.agents_working, counts.agents_working === 1 ? "agent working" : "agents working", "minor", "sessions");
  add(counts.failed_messages, counts.failed_messages === 1 ? "message failed" : "messages failed", "fail", "messages");
  fill("counts", chips);
}

function renderSweep(state) {
  const el = document.getElementById("sweep-status");
  const sweep = state.last_sweep;
  el.className = "sweep-status";
  if (state.sweep_running) {
    el.textContent = `Sweeping since ${clock(sweep.started_at)}`;
    el.title = `Started by ${actorWords(sweep.by)}`;
  } else if (sweep && sweep.error) {
    el.className = "sweep-status fail";
    el.textContent = `Sweep failed ${ago(sweep.finished_at)}`;
    el.title = sweep.error;
  } else if (sweep && sweep.finished_at) {
    el.textContent = `Swept ${ago(sweep.finished_at)}`;
    el.title = sweep.summary || "";
  } else {
    el.textContent = "No sweep yet";
    el.title = "";
  }
  const button = document.getElementById("sweep");
  button.disabled = state.sweep_running || ui.busy.has("sweep");
}

function renderBanner(state) {
  const banners = state.warnings.map((warning) => h("div", { class: "banner", text: warning }));
  if (ui.error) {
    banners.unshift(h("div", { class: "banner fail", text: `Desk could not refresh: ${ui.error}. Showing what it had at ${ui.lastOk ? ui.lastOk.toLocaleTimeString() : "load"}.` }));
  }
  fill("banner", banners);
}

function renderNext(step, state) {
  ui.next = step || null;
  if (!step) {
    const waiting = state.counts.sessions_waiting;
    fill("next", h("div", { class: "card empty-card" },
      h("strong", { text: "Nothing prepared for you right now" }),
      waiting ? `${waiting} session${waiting === 1 ? " is" : "s are"} waiting below; a sweep turns them into steps.` : "Agents are on it. Sweep now to check for new asks."));
    return;
  }
  fill("next",
    sectionHead("Next up", ui.orderChanged && h("span", { class: "hint" },
      "The order changed since you looked · ",
      h("button", { class: "link-button", type: "button", onclick: () => { ui.order = null; render(); } }, "re-sort"))),
    h("article", { class: "card next-card" }, stepBody(step, state, true)));
}

function queueRow(step, state, snoozed) {
  const key = `step:${step.id}`;
  const open = ui.expanded.has(key);
  const firstReason = step.reasons[0];
  return h("div", { class: `row${open ? " open" : ""}${step.item.priority === "high" ? " high" : ""}` },
    h("div", { class: "row-head", onclick: () => toggle(key) },
      h("span", { class: "rank", title: rankTitle(step), text: Math.round(step.rank) }),
      h("div", { class: "row-main" },
        h("span", { class: "row-title", text: step.ask }),
        h("div", { class: "row-line2" }, h("span", { class: "row-sub", text: step.item.title }))),
      h("div", { class: "row-side" },
        isNew(step) && h("span", { class: "chip new", text: "new" }),
        step.pin !== null && h("span", { class: "chip pin", text: `#${step.pin}` }),
        firstReason && h("span", { class: "chip", text: firstReason }),
        snoozed
          ? h("span", { class: "row-age", text: `until ${when(new Date(step.snoozed_until))}` })
          : h("span", { class: "row-age", text: ago(step.created_at) }))),
    open && h("div", { class: "row-body" }, h("div", { class: "step-full" },
      snoozed && h("div", { class: "actions" },
        h("button", { class: "button", type: "button", onclick: () => act(step, "snooze", { until: null }) }, "Unsnooze")),
      stepBody(step, state, false))));
}

function renderQueue(rest, state) {
  if (!rest.length && !state.snoozed.length) { fill("queue"); return; }
  const shown = ui.showAllQueue ? rest : rest.slice(0, QUEUE_TOP);
  const hidden = rest.length - shown.length;
  const list = rest.length
    ? h("div", { class: "list" },
        shown.map((step) => queueRow(step, state, false)),
        (hidden > 0 || ui.showAllQueue) && rest.length > QUEUE_TOP && h("div", { class: "more-row" },
          h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllQueue = !ui.showAllQueue; render(); } },
            ui.showAllQueue ? "Show fewer" : `Show ${hidden} more`)))
    : null;
  const snoozed = state.snoozed.length
    ? disclosure("snoozed", "group", [`Snoozed`, h("span", { class: "group-count", text: state.snoozed.length })],
        h("div", { class: "list" }, state.snoozed.map((step) => queueRow(step, state, true))), false)
    : null;
  fill("queue", sectionHead("Then", h("span", { class: "hint", text: rest.length ? `${rest.length} more for you` : "" })), list, snoozed);
}

function renderWaiting(state) {
  const sessions = state.waiting_sessions;
  if (!sessions.length) { fill("waiting"); return; }
  fill("waiting",
    sectionHead("Sessions waiting, not prepared yet", h("span", { class: "hint", text: "A sweep turns these into steps; you can answer directly." })),
    h("div", { class: "waiting-grid" }, sessions.map((session) => {
      const key = `msg:session:${session.session_id}`;
      const replying = ui.expanded.has(key);
      return h("div", { class: "card session-card" },
        h("div", { class: "name" }, stateDot("blocked"), h("span", { text: sessionLabel(session, session.session_id) }),
          h("span", { class: "meta", text: `${(session.cwd || "").split("/").pop()} · ${ago(session.updated_at)}` })),
        h("div", { class: "needs", text: session.needs || session.detail || "Waiting for input" }),
        session.last_message_html && disclosure(`last:${session.session_id}`, "more", "Its last message",
          h("div", { class: "prose", html: session.last_message_html }), false),
        linkList(session.links),
        replying
          ? composer(key, { session, target: { session_id: session.session_id }, placeholder: "Answer this session… (Ctrl+Enter sends)" })
          : h("div", { class: "actions" }, h("button", { class: "button", type: "button", onclick: () => toggle(key) }, "Reply")));
    })));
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
      h("span", { class: "row-age", text: ago(item.updated_at) })));
  if (!open) return h("div", { class: `row${item.priority === "high" ? " high" : ""}` }, head);
  const blocks = h("input", { "data-key": `blocks:${item.id}`, value: item.blocks, placeholder: "whose goal, in words" });
  blocks.addEventListener("change", () => patchItem(item, { blocks: blocks.value.trim() }));
  const goal = h("select", { onchange: () => patchItem(item, { goal_id: goal.value ? Number(goal.value) : null }) },
    h("option", { value: "", selected: item.goal_id === null }, "No goal"),
    goals.map(([id, text]) => h("option", { value: id, selected: id === item.goal_id }, clip(text, 60))));
  const stage = h("select", { onchange: () => patchItem(item, { stage: stage.value || null }) },
    h("option", { value: "", selected: item.stage === null }, "—"),
    Object.entries(STAGE_LABELS).map(([value, label]) => h("option", { value, selected: value === item.stage }, label)));
  return h("div", { class: `row open${item.priority === "high" ? " high" : ""}` }, head,
    h("div", { class: "row-body" },
      h("div", { class: "step-context" }, item.project && h("span", { text: item.project }),
        h("span", { class: "meta", text: `${item.key} · updated by ${actorWords(item.updated_by)} ${ago(item.updated_at)}` })),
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
          state: primary[1] ? primary[1].state : "stopped",
          alive: primary[1] ? primary[1].alive : false,
        } : null,
        target: { item_id: item.id },
        itemId: item.id,
      })));
}

function renderWork(state) {
  const sessions = sessionMap(state);
  const add = h("input", { class: "field", "data-key": "add-task", placeholder: "Add a task…", value: ui.drafts.get("add-task") || "" });
  add.addEventListener("input", () => ui.drafts.set("add-task", add.value));
  add.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !add.value.trim()) return;
    const title = add.value.trim();
    run("add-task", () => api("PUT", "/api/items", { key: `note:${Date.now().toString(36)}`, title }), () => {
      ui.drafts.delete("add-task");
      toast(`Added: ${title}`);
    });
  });
  const groups = BALLS.map(([ball, label]) => {
    const items = state.items.filter((item) => item.ball === ball);
    if (!items.length) return null;
    return disclosure(`ball:${ball}`, `group ${ball}`, [label, h("span", { class: "group-count", text: items.length })],
      h("div", { class: "list" }, items.map((item) => itemRow(item, state, sessions))), ball !== "done");
  });
  fill("work",
    sectionHead("All work", h("span", { class: "spacer" }), h("div", { class: "add-task" }, add)),
    state.items.length ? groups : h("div", { class: "list" }, h("div", { class: "empty", text: "Nothing on Desk yet. A sweep fills this in from sessions, GitHub, Linear and Slack." })));
}

function renderGoals(state) {
  const week = state.goals.this_week;
  const counts = new Map();
  for (const item of state.items) if (item.goal_id !== null) counts.set(item.goal_id, (counts.get(item.goal_id) || 0) + 1);
  const save = (goals) => run("goals", () => api("PUT", `/api/goals/${week.week}`, { goals }), () => {
    for (const key of [...ui.drafts.keys()]) if (key.startsWith("goal:")) ui.drafts.delete(key);
    saveDrafts();
  });
  const current = () => week.goals.map((goal) => ({ id: goal.id, text: (ui.drafts.get(`goal:${goal.id}`) ?? goal.text).trim() }));
  const rows = week.goals.map((goal) => {
    const input = h("input", { class: "field", "data-key": `goal:${goal.id}`, value: ui.drafts.get(`goal:${goal.id}`) ?? goal.text });
    input.addEventListener("input", () => ui.drafts.set(`goal:${goal.id}`, input.value));
    input.addEventListener("change", () => save(current().filter((entry) => entry.text)));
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
  const save = () => run(key, () => api("PUT", "/api/guidance", { text: ui.drafts.get(key) ?? state.guidance }), () => {
    ui.drafts.delete(key);
    saveDrafts();
    toast("Guidance saved; every sweep reads it");
  });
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
    draftArea(feedbackKey, "Anything Desk got wrong or should do differently", 2, ""),
    h("div", { class: "panel-foot" },
      h("button", { class: "button small", type: "button", disabled: ui.busy.has(feedbackKey), onclick: () => sendFeedback(feedbackKey, {}) }, "Send")));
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
    sectionHead("Sessions", h("span", { class: "hint", text: `${state.counts.agents_working} working` })),
    sessions.length
      ? h("ul", { class: "side-list" }, shown.map((session) => {
          const key = `msg:session:${session.session_id}`;
          const open = ui.expanded.has(key);
          return h("li", {},
            h("div", { class: "side-row", onclick: () => toggle(key) },
              stateDot(session.state, `${session.state}${session.alive ? " · live" : ""}`),
              h("span", { class: "name", text: sessionLabel(session, session.session_id) }),
              !linked.has(session.session_id) && h("span", { class: "chip", text: "not on Desk" }),
              h("span", { class: "row-age", text: ago(session.updated_at) })),
            (session.needs || session.detail) && h("div", { class: "side-detail", text: session.needs || session.detail }),
            open && composer(key, { session, target: { session_id: session.session_id } }));
        }))
      : h("p", { class: "note", text: "No sessions in the last day." }),
    sessions.length > SESSIONS_TOP && h("button", { class: "link-button", type: "button", onclick: () => { ui.showAllSessions = !ui.showAllSessions; render(); } },
      ui.showAllSessions ? "Show fewer" : `Show all ${sessions.length}`),
    disclosure("start-session", "more", "Start a new session",
      composer(newKey, { session: null, target: null, placeholder: "What should the new session do? (Ctrl+Enter starts it)" }), false));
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
            h("span", { class: "row-age", text: clock(message.created_at) })),
          h("div", { class: "msg-text", title: message.text, text: message.text }),
          message.state === "failed" && h("div", { class: "msg-detail", text: message.detail }),
          message.state === "failed" && h("div", {}, h("button", {
            class: "button small", type: "button", disabled: ui.busy.has(`retry:${message.id}`),
            onclick: () => run(`retry:${message.id}`, () => api("POST", `/api/messages/${message.id}/retry`), () => toast("Retrying")),
          }, "Retry")))))
      : h("p", { class: "note", text: "Messages you send from Desk show here with their delivery state." }));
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

function captureFocus() {
  const el = document.activeElement;
  if (!el || !el.dataset || !el.dataset.key) return null;
  return { key: el.dataset.key, start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop };
}

function restoreFocus(focus) {
  if (!focus) return;
  const el = document.querySelector(`[data-key="${CSS.escape(focus.key)}"]`);
  if (!el) return;
  el.focus({ preventScroll: true });
  if (typeof focus.start === "number" && el.setSelectionRange) {
    try { el.setSelectionRange(focus.start, focus.end); } catch { /* select elements */ }
  }
  el.scrollTop = focus.scroll;
}

function safeRender() {
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.toString().trim()) {
    ui.pendingRender = true;
    renderStatus();
    return;
  }
  render();
}

function render() {
  const state = ui.state;
  if (!state) return;
  ui.pendingRender = false;
  const focus = captureFocus();
  renderCounts(state);
  renderSweep(state);
  renderBanner(state);
  const queue = displayedQueue(state.queue);
  renderNext(queue[0], state);
  renderQueue(queue.slice(1), state);
  renderWaiting(state);
  renderWork(state);
  renderGoals(state);
  renderGuidance(state);
  renderSessions(state);
  renderMessages(state);
  renderStatus();
  restoreFocus(focus);
  ui.renderedAt = Date.now();
}

// Events

document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
  if (event.target.closest && event.target.closest("input, textarea, select, [contenteditable]")) return;
  const step = ui.next;
  if (!step) return;
  if (event.key === "d") act(step, "done");
  else if (event.key === "x") act(step, "dismiss");
  else if (event.key === "z") act(step, "snooze", { until: isoUtc(new Date(Date.now() + 3600e3)) });
  else if (event.key === "r") {
    const area = document.querySelector(`[data-key="msg:step:${step.id}"]`);
    if (area) { event.preventDefault(); area.focus(); }
  }
});

document.addEventListener("click", (event) => {
  for (const open of document.querySelectorAll("details.menu[open]")) {
    if (!open.contains(event.target)) open.open = false;
  }
});

document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  if (ui.pendingRender && selection && selection.isCollapsed) render();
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

document.getElementById("sweep").addEventListener("click", sweepNow);

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
