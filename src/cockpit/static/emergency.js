// The emergency page (SPEC SESSION-21): plain DOM calls and fetch, no other script, so it keeps working when the
// main page's scripts break. It reads /api/emergency every few seconds, faster while Claude answers.
"use strict";

const ACCOUNT_KEY = "cockpit-emergency-account";
const FAST_MS = 2000;
const SLOW_MS = 15000;
// How long a read and an action wait for Cockpit: Stop and Close wait up to 3 s for a turn to end.
const READ_WAIT_MS = 20000;
const ACT_WAIT_MS = 30000;

const turnsBox = document.getElementById("turns");
const accountsBox = document.getElementById("accounts");
const form = document.getElementById("compose");
const textBox = document.getElementById("text");
const sendButton = document.getElementById("send");
const stopButton = document.getElementById("stop");
const closeButton = document.getElementById("close");
const statusLine = document.getElementById("status");
const where = document.getElementById("where");

let timer = null;
let shown = "";
// The session and its turn count as last drawn: Stop and Close name them, so they act on what the user saw.
let seen = { session_id: null, count: 0 };
// Reads and actions are counted. A read is drawn only when it is the latest and no action overlapped it, so a read
// that Cockpit answered before an action took effect cannot redraw over what the action's own answer shows.
let reads = 0;
let actions = 0;
let acting = 0;

function remembered() {
  try { return localStorage.getItem(ACCOUNT_KEY); } catch { return null; }
}

function remember(name) {
  try { localStorage.setItem(ACCOUNT_KEY, name); } catch { /* the choice is only a convenience */ }
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function say(text, problem) {
  statusLine.textContent = text;
  statusLine.className = problem ? "problem" : "";
}

function renderAccounts(view) {
  const picked = accountsBox.querySelector("input:checked")?.value;
  const last = view.turns.length ? view.turns[view.turns.length - 1].account : null;
  const names = view.accounts.map((account) => account.name);
  const choice = [picked, remembered(), last].find((name) => name && names.includes(name))
    || (view.accounts.find((account) => account.signed_in) || view.accounts[0]).name;
  for (const label of accountsBox.querySelectorAll("label")) label.remove();
  for (const account of view.accounts) {
    const label = element("label");
    const input = element("input");
    input.type = "radio";
    input.name = "account";
    input.value = account.name;
    input.checked = account.name === choice;
    input.addEventListener("change", () => remember(account.name));
    label.append(input, account.name);
    if (!account.signed_in) label.append(element("span", "signed-out", "signed out"));
    accountsBox.append(label);
  }
}

function renderTurns(view) {
  // Redraw only when something changed, so a reader's place and selection stay put between reads.
  const key = JSON.stringify(view.turns);
  if (key === shown) return;
  const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 40;
  shown = key;
  turnsBox.replaceChildren();
  if (!view.turns.length) {
    turnsBox.append(element("p", "about", "No messages yet. Write what is broken below, and Claude starts a new session."));
  }
  for (const turn of view.turns) {
    const box = element("article", "turn");
    box.append(element("p", "who", `You, on the ${turn.account} account, ${turn.at.slice(0, 16).replace("T", " ")} UTC`));
    box.append(element("p", "you", turn.text));
    const replies = element("div", "replies");
    for (const event of turn.events) {
      if (event.kind === "call") replies.append(element("p", "call", event.text));
      else if (event.kind === "refused") replies.append(element("p", "refused", `Refused: ${event.text}`));
      else if (event.kind === "error") replies.append(element("p", "error", event.text));
      else if (event.kind === "output") replies.append(element("pre", "output", event.text));
      else replies.append(element("p", "says", event.text));
    }
    if (turn.running) replies.append(element("p", "working", "Claude is working…"));
    if (replies.childElementCount) box.append(replies);
    turnsBox.append(box);
  }
  if (atBottom) window.scrollTo(0, document.body.scrollHeight);
}

function render(view) {
  const running = view.turns.some((turn) => turn.running);
  where.textContent = view.session_id
    ? `Session ${view.session_id}, working in ${view.cwd}.`
    : "No session is open. Your next message starts a new one.";
  renderAccounts(view);
  renderTurns(view);
  seen = { session_id: view.session_id, count: view.count };
  sendButton.disabled = running;
  stopButton.hidden = !running;
  closeButton.disabled = !view.session_id;
  return running;
}

async function call(method, path, body, waitMs) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      signal: AbortSignal.timeout(waitMs),
    });
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? `no answer within ${waitMs / 1000} seconds` : error.message);
  }
  if (response.status === 401) {
    window.location.href = "/";
    throw new Error("Sign in again");
  }
  const data = await response.json().catch(() => ({ detail: `Cockpit answered ${response.status}` }));
  if (!response.ok) throw new Error(data.detail || `Cockpit answered ${response.status}`);
  return data;
}

async function refresh() {
  clearTimeout(timer);
  const ticket = ++reads;
  const quiet = acting === 0;
  const actionsBefore = actions;
  let wait = FAST_MS;
  try {
    const view = await call("GET", "/api/emergency", null, READ_WAIT_MS);
    if (ticket === reads && quiet && acting === 0 && actions === actionsBefore) {
      wait = render(view) ? FAST_MS : SLOW_MS;
      if (statusLine.className === "problem" && statusLine.dataset.from === "read") say("");
    }
  } catch (error) {
    if (ticket === reads && acting === 0) {
      say(`Cockpit did not answer: ${error.message}. Trying again.`, true);
      statusLine.dataset.from = "read";
      wait = SLOW_MS;
    }
  } finally {
    // The latest read always sets the next one, whatever happened to it, so reading never stops.
    if (ticket === reads) {
      clearTimeout(timer);
      timer = setTimeout(refresh, wait);
    }
  }
}

async function act(method, path, body, doing) {
  say(doing);
  statusLine.dataset.from = "act";
  const ticket = ++actions;
  acting += 1;
  try {
    const view = await call(method, path, body, ACT_WAIT_MS);
    if (ticket === actions) render(view);
    say("");
    return true;
  } catch (error) {
    say(error.message, true);
    return false;
  } finally {
    acting -= 1;
    clearTimeout(timer);
    timer = setTimeout(refresh, FAST_MS);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = textBox.value.trim();
  const account = accountsBox.querySelector("input:checked")?.value;
  if (!text || !account) return;
  sendButton.disabled = true;
  if (await act("POST", "/api/emergency/send", { text, account }, "Sending…")) {
    // Only the message sent: anything written while it went stays.
    if (textBox.value.trim() === text) textBox.value = "";
    window.scrollTo(0, document.body.scrollHeight);
  } else {
    sendButton.disabled = false;
  }
});

textBox.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.requestSubmit();
});

stopButton.addEventListener("click", () => act("POST", "/api/emergency/stop", seen, "Stopping…"));

closeButton.addEventListener("click", () => {
  const answering = !stopButton.hidden ? " Claude stops answering," : "";
  if (window.confirm(`Close this session?${answering} Claude forgets the conversation and it leaves Cockpit's list; its transcript stays on the devbox. Your next message starts a new session.`)) {
    act("POST", "/api/emergency/close", { ...seen, end_answer: true }, "Closing…");
  }
});

document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
refresh();
