"use strict";

// The Pages tab (SPEC API-4): every HTML page sessions shared on an item, open or closed, last changed
// first and grouped by the day of that change. The box finds a page by its title or its item's title.
// On a wide screen a click shows the page beside the list, sandboxed as a step's figure is (its own
// origin, no access to Cockpit); a phone, or a click with a modifier key, opens the page itself.
// `?id=N` names the page shown, so a link can point at one.
//
// Comments (SPEC NEXT-38): the shown page carries a comment column (page-comments.js). A step's link to a page
// opens `?id=N&step=M`: the step's ask on top, the page with its comments, and the step's reply box under it,
// whose Send takes the comments with the answer. Without a step, or once the step is with its session, the
// comments go only with Add as new item.

const POLL_MS = 60e3;
// Below this width the list takes the whole screen and a row opens its page (pages.css hides the preview).
const SIDE_BY_SIDE = matchMedia("(min-width: 901px)");
const icon = (name) => Icons.icon(name);
let pages = [];
let shown = Number(new URLSearchParams(location.search).get("id")) || null;
// The step the page was opened from, for good: a step link opens its own tab.
const stepId = Number(new URLSearchParams(location.search).get("step")) || null;
let drawnPrint = "";
// Cockpit's state, for the step, its unsent page comments on other pages, and the checkouts Add starts in.
let state = null;
// The comment column on the shown frame, or null.
let column = null;
// The answer just sent from here, while Take back can still stop it: {message, timer}.
let sent = null;
let busy = false;
let replyError = "";
// A comment Cockpit refused because the page changed, for the next version's column to show.
let carried = "";
const REPLY_KEY = `cockpit.pages.reply:${stepId}`;
if (stepId) document.body.classList.add("pages-step-mode");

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
  // A read waits through a restart of Cockpit (CODE-5).
  return answer(await readThroughRestart(path, { credentials: "same-origin" }));
}

// A write: tried again through a restart while it is fresh, and done once (the action key, CODE-5).
async function write(path, body) {
  return answer(await sendAction(path, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }, TRY_MS, null));
}

function answer({ response, data }) {
  if (response.status === 401) {
    location.href = "/auth/google";
    throw Object.assign(new Error("Signed out"), { status: 401 });
  }
  if (!response.ok) throw Object.assign(new Error(data.detail || `Cockpit answered ${response.status}`), { status: response.status });
  return data;
}

// "Today", "Yesterday", or "Thursday 15 October", in this browser's time.
function dayWords(iso) {
  const day = new Date(iso);
  const today = new Date();
  const start = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysAgo = Math.round((start(today) - start(day)) / 864e5);
  if (daysAgo === 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  return day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

function clock(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

// "today at 14:37", "yesterday at 14:37" or "on Thursday 15 October at 14:37".
function when(iso) {
  const day = dayWords(iso);
  const words = day === "Today" || day === "Yesterday" ? day.toLowerCase() : `on ${day}`;
  return `${words} at ${clock(iso)}`;
}

// Who shared the page: a session by its name, the user as "you".
function sharedBy(addedBy) {
  if (addedBy === "user") return "you";
  if (addedBy === "cockpit") return "Cockpit";
  return addedBy.replace(/^agent:/, "");
}

const closed = (page) => page.item_archived || page.item_stage === "done";
const itemHref = (page) => `/#home/item/${page.item_id}`;

function matching(term) {
  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  return pages.filter((page) => {
    const text = `${page.title} ${page.item_title}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function renderCount() {
  const items = new Set(pages.map((page) => page.item_id)).size;
  document.getElementById("pages-count").textContent = pages.length
    ? `${pages.length} ${pages.length === 1 ? "page" : "pages"} on ${items} ${items === 1 ? "item" : "items"}, last changed first.`
    : "No pages yet.";
}

function row(page) {
  const link = h("a", { class: "pages-row", href: page.url, target: "_blank", rel: "noopener", "data-page": page.id,
    "aria-current": page.id === shown ? "true" : null },
    icon("doc"),
    h("span", { class: "pages-row-text" },
      h("span", { class: "pages-row-title", text: page.title }),
      h("span", { class: "pages-row-item" },
        h("span", { text: page.item_title }),
        closed(page) && h("span", { class: "pages-closed", text: "closed" }))),
    h("time", { class: "pages-row-time", datetime: page.updated_at, text: clock(page.updated_at) }));
  link.addEventListener("click", (event) => {
    if (!SIDE_BY_SIDE.matches || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    show(page.id, true);
  });
  return link;
}

function renderList() {
  const term = document.getElementById("pages-find").value.trim();
  const found = matching(term);
  const list = document.getElementById("pages-list");
  // A redraw keeps the keyboard on the row it was on.
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.page : null;
  if (!pages.length) {
    list.replaceChildren(h("p", { class: "pages-empty" },
      "Sessions share reports, plans and charts on an item with ", h("code", { text: "cockpit page add" }),
      "; each one shows here."));
    return;
  }
  if (!found.length) {
    list.replaceChildren(h("p", { class: "pages-empty", text: `No page or item title holds “${term}”.` }));
    return;
  }
  const days = new Map();
  for (const page of found) {
    const day = dayWords(page.updated_at);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(page);
  }
  list.replaceChildren(...[...days].map(([day, entries]) => h("section", { class: "pages-day" },
    h("h2", { text: day }),
    h("ul", null, entries.map((page) => h("li", null, row(page)))))));
  if (focused) list.querySelector(`[data-page="${focused}"]`)?.focus({ preventScroll: true });
}

function previewHead(page) {
  const version = page.revision > 1 ? `version ${page.revision}, ` : "";
  const changed = page.updated_at === page.created_at ? "shared" : "changed";
  // All work opens only items still on it; an archived item, or one done long enough ago to have left it, is named
  // without a link.
  const item = page.item_on_board ? h("a", { href: itemHref(page), text: page.item_title }) : h("span", { text: page.item_title });
  return h("header", { class: "pages-preview-head" },
    h("div", { class: "pages-preview-words" },
      h("h2", { text: page.title }),
      h("p", { class: "note" },
        "On ", item, closed(page) ? " (closed)" : "",
        `; ${version}${changed} by ${sharedBy(page.added_by)} ${when(page.updated_at)}.`)),
    h("a", { class: "button small", href: page.url, target: "_blank", rel: "noopener" }, icon("arrow"), "Open the page"));
}

// The step the page was opened from, as Cockpit's state has it, or null when it closed.
function theStep() {
  if (!stepId || !state) return null;
  return [...state.queue, ...state.ready_next, ...state.snoozed, ...state.with_agents].find((step) => step.id === stepId) || null;
}

// Whether the user's answer to the step can take comments now: open, and not with its session.
const stepTakes = (step) => Boolean(step && !step.handoff && !step.left);

function stepHead(step) {
  if (!step) {
    return h("div", { class: "pages-step" },
      h("p", { class: "pages-step-item", text: state ? "This step is closed" : "Loading the step…" }),
      state && h("p", { class: "note", text: "Comments you leave here go only with Add as new item." }));
  }
  return h("div", { class: "pages-step" },
    h("p", { class: "pages-step-item" }, h("a", { href: `/#home/item/${step.item_id}`, text: step.item.title })),
    h("p", { class: "pages-step-ask", text: step.ask }),
    !stepTakes(step) && !sent && h("p", { class: "note", text: "This step is with its session now. Comments you leave here go only with Add as new item." }));
}

function renderPreview() {
  const pane = document.getElementById("pages-preview");
  const page = pages.find((entry) => entry.id === shown);
  if (!page) {
    detachColumn();
    pane.replaceChildren(h("p", { class: "pages-empty", text: stepId && pages.length ? "This page no longer exists." : pages.length ? "Choose a page to read it here." : "" }));
    return;
  }
  // The frame stays in place while the page is the same version, since moving a frame reloads it and
  // would lose the reader's place; a new version or another page gets a new frame.
  const src = `/pages/${page.id}/figure?comments=1&v=${page.revision}`;
  const frame = pane.querySelector("iframe");
  const step = theStep();
  const takes = stepTakes(step) ? step.id : null;
  if (frame && frame.dataset.src === src && column && column.stepId === takes) {
    pane.querySelector(".pages-preview-head").replaceWith(previewHead(page));
    pane.querySelector(".pages-step")?.replaceWith(stepHead(step));
    column.refresh();
    renderReply();
    return;
  }
  // A comment being written goes on to the new column, which shows it to place again.
  if (column && column.draftText()) carried = column.draftText();
  detachColumn();
  if (frame && frame.dataset.src === src) {
    // The step started or stopped taking comments: the same frame gets a new column for where comments now go.
    const aside = h("aside", { class: "pc-column", "aria-label": "Comments on the page" });
    pane.querySelector(".pc-column").replaceWith(aside);
    attachColumn(frame, page, takes, aside);
    pane.querySelector(".pages-step")?.replaceWith(stepHead(step));
    return;
  }
  const fresh = h("iframe", {
    class: "pages-frame", src, "data-src": src, "aria-label": page.title,
    sandbox: "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads",
  });
  const aside = h("aside", { class: "pc-column", "aria-label": "Comments on the page" });
  pane.replaceChildren(...[
    stepId && stepHead(step),
    previewHead(page),
    h("div", { class: "pages-reader" }, fresh, aside),
    h("div", { class: "pages-reply", id: "pages-reply" }),
  ].filter(Boolean));
  attachColumn(fresh, page, takes, aside);
}

function attachColumn(frame, page, takes, aside) {
  column = PageComments.attach({
    frame, page: { id: page.id, revision: page.revision }, stepId: takes, column: aside,
    onChange: renderReply, onStale: (text) => { carried = text; refresh(); }, carried,
  });
  carried = "";
  renderReply();
}

function detachColumn() {
  if (column) column.detach();
  column = null;
}

// The words in the reply box: localStorage holds them across a reload and between tabs where the browser
// allows it, and the page keeps its own copy, which counts while storage did not take the last words.
let reply = "";
let replyStored = true;

function savedReply() {
  if (!replyStored) return reply;
  try {
    reply = localStorage.getItem(REPLY_KEY) || "";
  } catch {
    // Storage blocked: the page's own copy holds the words.
  }
  return reply;
}

function keepReply(text) {
  reply = text;
  try {
    if (text) localStorage.setItem(REPLY_KEY, text); else localStorage.removeItem(REPLY_KEY);
    replyStored = true;
  } catch {
    // A private window or a full storage keeps no draft across a reload; the box still works.
    replyStored = false;
  }
}

// Under the page: the step's reply box, whose Send takes the user's words and their page comments on the step,
// and Add as new item, which makes a to-do of the comments on this page. Without a step only Add shows.
function renderReply() {
  const box = document.getElementById("pages-reply");
  if (!box || !column) return;
  const step = theStep();
  const takes = stepTakes(step);
  const here = column.mine();
  // This step's unsent comments on its item's other pages go with the answer too.
  const elsewhere = takes && state ? state.page_comments.filter((entry) => entry.step_id === step.id && entry.page_id !== shown) : [];
  const count = here.length + elsewhere.length;
  const focused = document.activeElement && document.activeElement.id === "pages-reply-text";
  if (sent) {
    box.replaceChildren(h("div", { class: "pages-reply-sent", role: "status" },
      h("p", null, h("b", { text: "Sent to the step's session." }), " It goes once this notice is gone; until then Take back stops it."),
      h("button", { class: "button small", type: "button", disabled: busy, onclick: takeBack }, icon("back"), "Take back")));
    return;
  }
  const pending = takes
    ? (count ? h("p", { class: "pages-pending" }, h("b", { text: `${count} page comment${count === 1 ? "" : "s"}` }),
      " go with this answer", elsewhere.length ? ` (${elsewhere.length} on another page)` : "", ".")
      : h("p", { class: "pages-pending quiet", text: "No page comments yet. Select words on the page, or pick a part, to comment." }))
    : h("p", { class: "pages-pending" + (here.length ? "" : " quiet"),
      text: here.length ? `${here.length} unsent comment${here.length === 1 ? "" : "s"} on this page.` : "Comments you leave here go to a new item with Add as new item." });
  const area = takes && h("textarea", { class: "field", id: "pages-reply-text", rows: 2, "aria-label": "Your answer to the step",
    placeholder: "Your answer to the step (optional with page comments)", disabled: busy });
  if (area) area.value = savedReply();
  const sendButton = takes && h("button", { class: "button primary", type: "button", disabled: busy || (!count && !savedReply().trim()), onclick: send },
    icon("send"), "Send");
  const addButton = h("button", {
    class: "button ghost", type: "button", disabled: busy || !here.length, onclick: addAsItem,
    title: "Makes a new to-do from your unsent comments on this page and starts a session on it, as Add does. The step stays as it is.",
  }, icon("plus"), "Add as new item");
  if (area) {
    area.addEventListener("input", () => {
      keepReply(area.value);
      sendButton.disabled = busy || (!count && !area.value.trim());
    });
    area.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
    });
  }
  box.replaceChildren(...[
    pending,
    area,
    h("div", { class: "pages-reply-buttons" }, addButton, sendButton),
    replyError && h("p", { class: "pc-error", role: "alert", text: replyError }),
  ].filter(Boolean));
  if (focused && area) area.focus();
}

async function send() {
  const step = theStep();
  if (busy || !stepTakes(step)) return;
  busy = true;
  replyError = "";
  renderReply();
  try {
    const text = savedReply();
    const message = await write(`/api/steps/${step.id}/hand-off`, { text });
    keepReply("");
    sent = { message, text };
    // The message waits for Take back (SPEC MSG-8); once the notice goes, it goes at once.
    sent.releaseAt = Date.now() + TAKE_BACK_SHOWN_MS;
    sent.timer = setTimeout(release, TAKE_BACK_SHOWN_MS);
  } catch (error) {
    replyError = `Not sent: ${error.message}`;
    logError("sending page comments with an answer", error);
  } finally {
    busy = false;
  }
  await reload();
}

async function release() {
  const message = sent && sent.message;
  sent = null;
  renderReply();
  if (!message) return;
  try {
    await write(`/api/messages/${message.id}/release`, {});
  } catch (error) {
    // Cockpit's own loop sends it once Take back's minute is over.
    logError("releasing an answer from a page", error);
  }
}

async function takeBack() {
  if (!sent || busy) return;
  busy = true;
  // The notice's timer would release the message while Take back is on its way.
  clearTimeout(sent.timer);
  const words = sent.text;
  renderReply();
  try {
    await write(`/api/steps/${stepId}/return`, {});
    // The words come back into the box, and the comments come back unsent.
    keepReply(words);
    sent = null;
  } catch (error) {
    replyError = `Not taken back: ${error.message}`;
    logError("taking back an answer from a page", error);
    // Take back stays for a second try until the notice's time is up.
    if (sent) sent.timer = setTimeout(release, Math.max(0, sent.releaseAt - Date.now()));
  } finally {
    busy = false;
  }
  await reload();
}

// Add as new item: a to-do of the user's unsent comments on this page, whose session starts as Add starts one.
async function addAsItem() {
  const ids = column.mine().map((comment) => comment.id);
  if (busy || !ids.length) return;
  busy = true;
  replyError = "";
  renderReply();
  try {
    const item = await write(`/api/item-pages/${shown}/comments/item`, { comment_ids: ids });
    try {
      await write("/api/messages", {
        text: item.summary, target: { item_id: item.id, step_id: null, session_id: null, new_cwd: state.checkouts[0] },
      });
      replyError = "";
      notice(`Added as item ${item.id}. A session starts on it.`);
    } catch (error) {
      replyError = `Added as item ${item.id}, but its session did not start; the sweeper starts it. (${error.message})`;
      logError("starting the session of a page comments item", error);
    }
  } catch (error) {
    replyError = `Not added: ${error.message}`;
    logError("adding page comments as an item", error);
  } finally {
    busy = false;
  }
  await reload();
}

function notice(text) {
  const banner = document.getElementById("banner");
  banner.replaceChildren(h("div", { class: "banner", role: "status", text }));
  setTimeout(() => { if (banner.textContent === text) banner.replaceChildren(); }, 8000);
}

async function reload() {
  await loadState();
  renderPreview();
}

// The page the address names, else on a wide screen the last one changed.
function choose() {
  const named = Number(new URLSearchParams(location.search).get("id")) || null;
  if (pages.some((page) => page.id === named)) shown = named;
  else shown = SIDE_BY_SIDE.matches && pages[0] && !stepId ? pages[0].id : null;
}

function show(id, push) {
  shown = id;
  if (push) history.pushState(null, "", `/pages?id=${id}`);
  for (const link of document.querySelectorAll(".pages-row")) {
    if (Number(link.dataset.page) === id) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  }
  renderPreview();
}

async function load() {
  const data = await api("/api/pages");
  // The day is in the print, so "Today" becomes "Yesterday" after midnight.
  const print = JSON.stringify([data.pages, new Date().toDateString()]);
  if (print === drawnPrint) {
    // The step may have gone to its session or come back meanwhile, which moves where comments go.
    const step = theStep();
    if (column && column.stepId !== (stepTakes(step) ? step.id : null)) renderPreview();
    else if (column) {
      // A session may have asked the step again meanwhile: the heading shows the question the answer goes to.
      document.querySelector("#pages-preview .pages-step")?.replaceWith(stepHead(step));
      column.refresh();
    }
    return;
  }
  drawnPrint = print;
  pages = data.pages;
  // A page the user chose stays while it exists, whatever the address says.
  if (!pages.some((page) => page.id === shown)) choose();
  renderCount();
  renderList();
  renderPreview();
}

// The brand key lights amber while a step waits for the user, as on the other pages.
async function loadState() {
  try {
    state = await api("/api/state");
    document.body.toggleAttribute("data-waiting", state.counts.waiting_on_user > 0);
  } catch (error) {
    logError("reading Cockpit's state", error);
  }
}

function refresh() {
  load().then(() => document.getElementById("banner").replaceChildren()).catch((error) => {
    logError("loading the pages", error);
    document.getElementById("banner").replaceChildren(h("div", { class: "banner fail", text: `Cockpit could not load the pages: ${error.message}` }));
  });
}

function showChosen() {
  choose();
  show(shown, false);
}

// How long the notice with Take back shows; the server holds the message 60 s (store.TAKE_BACK_LIMIT).
const TAKE_BACK_SHOWN_MS = 55e3;

// P picks a part of the page and Escape stops, also with the keyboard outside the page. The G chord's P
// (Priorities) is the keyboard layer's, which takes the key first.
document.addEventListener("keydown", (event) => {
  if (!column || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.closest && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (event.key === "p" || event.key === "P") { event.preventDefault(); column.togglePick(); }
  else if (event.key === "Escape") column.cancel();
});
document.getElementById("pages-find").addEventListener("input", renderList);
addEventListener("popstate", showChosen);
// A phone turned or a window widened shows the preview, with a page in it.
SIDE_BY_SIDE.addEventListener("change", showChosen);
loadState().then(refresh);
setInterval(() => { if (!document.hidden) loadState().then(refresh); }, POLL_MS);
addEventListener("online", () => refresh());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  loadState().then(refresh);
});
