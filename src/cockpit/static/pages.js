"use strict";

// The Pages tab (SPEC API-4): every HTML page sessions shared on an item, open or closed, last changed
// first and grouped by the day of that change. The box finds a page by its title or its item's title.
// On a wide screen a click shows the page beside the list, sandboxed as a step's figure is (its own
// origin, no access to Cockpit); a phone, or a click with a modifier key, opens the page itself.
// `?id=N` names the page shown, so a link can point at one.

const POLL_MS = 60e3;
// Below this width the list takes the whole screen and a row opens its page (pages.css hides the preview).
const SIDE_BY_SIDE = matchMedia("(min-width: 901px)");
const icon = (name) => Icons.icon(name);
let pages = [];
let shown = Number(new URLSearchParams(location.search).get("id")) || null;
let drawnPrint = "";

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "class") el.className = value;
    else if (name === "text") el.textContent = value;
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
  const { response, data } = await readThroughRestart(path, { credentials: "same-origin" });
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
  Loading.settle(list);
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

function renderPreview() {
  const pane = document.getElementById("pages-preview");
  const page = pages.find((entry) => entry.id === shown);
  if (!page) {
    pane.replaceChildren(h("p", { class: "pages-empty", text: pages.length ? "Choose a page to read it here." : "" }));
    return;
  }
  // The frame stays in place while the page is the same version, since moving a frame reloads it and
  // would lose the reader's place; a new version or another page gets a new frame.
  const src = `/pages/${page.id}/figure?v=${page.revision}`;
  const frame = pane.querySelector("iframe");
  if (frame && frame.dataset.src === src) {
    pane.querySelector(".pages-preview-head").replaceWith(previewHead(page));
    return;
  }
  const fresh = h("iframe", {
    class: "pages-frame", src, "data-src": src, "aria-label": page.title,
    sandbox: "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads",
  });
  Loading.frame(fresh);
  pane.replaceChildren(previewHead(page), fresh);
}

// The page the address names, else on a wide screen the last one changed.
function choose() {
  const named = Number(new URLSearchParams(location.search).get("id")) || null;
  if (pages.some((page) => page.id === named)) shown = named;
  else shown = SIDE_BY_SIDE.matches && pages[0] ? pages[0].id : null;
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
  if (print === drawnPrint) return;
  drawnPrint = print;
  pages = data.pages;
  // A page the user chose stays while it exists, whatever the address says.
  if (!pages.some((page) => page.id === shown)) choose();
  renderCount();
  renderList();
  renderPreview();
}

// The brand key lights amber while a step waits for the user, as on the other pages.
async function loadWaiting() {
  try {
    const state = await api("/api/state");
    document.body.toggleAttribute("data-waiting", state.counts.waiting_on_user > 0);
  } catch (error) {
    logError("reading whether a step waits for you", error);
  }
}

function refresh() {
  load().then(() => document.getElementById("banner").replaceChildren()).catch((error) => {
    logError("loading the pages", error);
    Loading.failed(document);
    document.getElementById("banner").replaceChildren(h("div", { class: "banner fail", text: `Cockpit could not load the pages: ${error.message}` }));
  });
}

function showChosen() {
  choose();
  show(shown, false);
}

document.getElementById("pages-find").addEventListener("input", renderList);
addEventListener("popstate", showChosen);
// A phone turned or a window widened shows the preview, with a page in it.
SIDE_BY_SIDE.addEventListener("change", showChosen);
refresh();
loadWaiting();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
addEventListener("online", () => refresh());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  refresh();
  loadWaiting();
});
