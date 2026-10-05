"use strict";

// The spec page: docs/SPEC.md block by block. Fela comments on a block, edits
// one block, or edits the whole file. Text goes in with textContent; only the
// server's *_html fields (Markdown rendered without raw HTML) use innerHTML.

const POLL_MS = 15000;
const TOAST_MS = 7000;
// Values offered for these columns; a value already in the row is always kept as an option.
const CHOICES = {
  Origin: ["User", "User (pain)", "Agent"],
  Strength: ["Must", "Should", "Could", "Agent default", "Cut?"],
  Status: ["Live", "In build", "Not done", "Dropped"],
};
const STATUS_ORDER = ["Not done", "In build", "Live", "Dropped"];
const SHOWN_COLUMNS = new Set(["ID", "Requirement", "Origin", "Strength", "Status", "Comments"]);

const ui = {
  spec: null,
  fingerprint: "",
  // What Fela has open: one block's editor or comment box, or the whole-spec editor.
  editing: null,
  commenting: null,
  // The block tapped last; on touch screens it shows that block's actions.
  selected: null,
  drafts: new Map(),
  // The version the whole-spec editor opened on, and the newest version seen while something is open.
  allVersion: null,
  latestVersion: null,
  filter: null,
  // The id of the section heading in view, marked in the table of contents.
  section: "",
  busy: false,
  moved: false,
  toastTimer: null,
};

// The table of contents: a column beside the spec on wide screens, a row of chips under the
// header on narrow ones. Its links box and marker persist across redraws, so the row keeps its
// scroll position and the marker slides from the old section to the new one.
const toc = {
  nav: document.getElementById("toc"),
  links: null,
  marker: null,
  observer: null,
  lastY: 0,
  // Until then a scroll comes from a jump to a section and leaves the chip row in place.
  quietUntil: 0,
};
const narrow = window.matchMedia("(max-width: 900px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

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

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function ago(iso) {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function toast(text, fail = false) {
  const el = document.getElementById("toast");
  el.replaceChildren(h("span", { text }));
  el.className = fail ? "toast fail" : "toast";
  el.hidden = false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => { el.hidden = true; }, TOAST_MS);
}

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
  if (!response.ok) {
    const error = new Error(data.detail || `Cockpit answered ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function anyOpen() {
  return ui.editing !== null || ui.commenting !== null;
}

async function load() {
  try {
    const spec = await api("GET", "/api/spec");
    const fingerprint = JSON.stringify(spec);
    if (fingerprint === ui.fingerprint) return;
    if (anyOpen() && ui.spec) {
      // Leave what Fela has open alone; say the file moved and catch up when they close it.
      ui.latestVersion = spec.version;
      ui.moved = spec.version !== ui.spec.version;
      renderBanner();
      return;
    }
    ui.spec = spec;
    ui.fingerprint = fingerprint;
    ui.moved = false;
    render();
  } catch (error) {
    fill("banner", h("div", { class: "banner fail", text: `Could not load the spec: ${error.message}` }));
  }
}

// Blocks and their fields

function cell(block, name) {
  const index = block.columns.indexOf(name);
  return index < 0 ? "" : block.cells[index];
}

function cellHtml(block, name) {
  const index = block.columns.indexOf(name);
  return index < 0 ? "" : block.cells_html[index];
}

function isRequirement(block) {
  return block.kind === "row" && block.columns[0] === "ID" && /^[A-Z]+-\d+$/.test(block.cells[0]);
}

function rowText(values) {
  return `| ${values.map((value) => value.trim().split(/\s+/).join(" ").replaceAll("|", "\\|")).join(" | ")} |`;
}

// Saving

async function save(work, done) {
  if (ui.busy) return;
  ui.busy = true;
  try {
    const result = await work();
    done();
    if (!result.changed) toast("Nothing changed");
    else if (result.committed) toast("Saved to the spec and committed");
    else toast(`Saved to the spec, but the commit failed: ${result.commit_error}`, true);
  } catch (error) {
    toast(error.message, true);
  } finally {
    ui.busy = false;
    ui.fingerprint = "";
    await load();
    render();
  }
}

function savePart(block, newText) {
  if (!newText.trim() && !confirm("Remove this part from the spec?")) return;
  save(() => api("POST", "/api/spec/part", { old: block.text, new: newText }), () => {
    ui.editing = null;
    ui.drafts.delete(block.key);
  });
}

function sendComment(block) {
  const text = (ui.drafts.get(`comment:${block.key}`) || "").trim();
  if (!text) { toast("Write the comment first", true); return; }
  if (ui.busy) return;
  ui.busy = true;
  api("POST", "/api/feedback", { text, target: block.key, quote: block.text.slice(0, 4000), step_id: null, item_id: null })
    .then(() => {
      ui.drafts.delete(`comment:${block.key}`);
      ui.commenting = null;
      toast("Comment saved; an agent records it in the spec");
    }, (error) => toast(error.message, true))
    .finally(async () => {
      ui.busy = false;
      ui.fingerprint = "";
      await load();
      render();
    });
}

// Pieces

function actions(block) {
  const count = block.comments.length;
  return h("div", { class: count ? "block-actions shown" : "block-actions" },
    h("button", { class: "button small ghost", type: "button", onclick: () => openComment(block) },
      count ? `Comment · ${count}` : "Comment"),
    h("button", { class: "button small ghost", type: "button", onclick: () => openEditor(block) }, "Edit"));
}

function openComment(block) {
  ui.commenting = ui.commenting === block.key ? null : block.key;
  ui.editing = null;
  render();
  focusSoon(`comment:${block.key}`);
}

function openEditor(block) {
  ui.editing = ui.editing === block.key ? null : block.key;
  ui.commenting = null;
  render();
  focusSoon(`edit:${block.key}`);
}

function focusSoon(key) {
  const el = document.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (el) el.focus();
}

function closeAll() {
  ui.editing = null;
  ui.commenting = null;
  if (ui.moved) { ui.fingerprint = ""; load(); }
  render();
}

function commentList(comments) {
  if (!comments.length) return null;
  return h("ul", { class: "spec-comments" }, comments.map((comment) => h("li", {},
    h("div", { class: "meta" }, "You, ", h("span", { "data-time": comment.created_at, text: ago(comment.created_at) }), " · ",
      h("span", { class: comment.read_at ? "" : "waiting", text: comment.read_at ? "read by an agent" : "waiting for an agent" })),
    h("div", { class: "comment-text", text: comment.text }))));
}

function textBox(key, initial, rows, onSubmit) {
  if (!ui.drafts.has(key)) ui.drafts.set(key, initial);
  const area = h("textarea", { class: "field", rows, "data-key": key, value: ui.drafts.get(key) });
  area.addEventListener("input", () => ui.drafts.set(key, area.value));
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); onSubmit(); }
    if (event.key === "Escape") { event.preventDefault(); closeAll(); }
  });
  return area;
}

function commentBox(block) {
  if (ui.commenting !== block.key) return null;
  const send = () => sendComment(block);
  return h("div", { class: "spec-box" },
    textBox(`comment:${block.key}`, "", 3, send),
    h("div", { class: "edit-foot" },
      h("span", { class: "meta", text: "An agent records your comment in the spec. Ctrl+Enter sends." }),
      h("button", { class: "button", type: "button", onclick: closeAll }, "Cancel"),
      h("button", { class: "button primary", type: "button", onclick: send }, "Comment")));
}

function proseEditor(block) {
  const key = `edit:${block.key}`;
  const submit = () => savePart(block, ui.drafts.get(key) ?? block.text);
  return h("div", { class: "spec-box" },
    textBox(key, block.text, Math.min(14, block.text.split("\n").length + 2), submit),
    h("div", { class: "edit-foot" },
      h("span", { class: "meta", text: "Markdown. Leave it empty to remove this part. Ctrl+Enter saves." }),
      h("button", { class: "button", type: "button", onclick: closeAll }, "Cancel"),
      h("button", { class: "button primary", type: "button", onclick: submit }, "Save")));
}

function rowEditor(block) {
  const key = `row:${block.key}`;
  if (!ui.drafts.has(key)) ui.drafts.set(key, [...block.cells]);
  const values = ui.drafts.get(key);
  const submit = () => savePart(block, rowText(values));
  const fields = block.columns.map((name, index) => {
    const value = values[index] ?? "";
    const dataKey = index === 1 ? `edit:${block.key}` : `edit:${block.key}:${index}`;
    let control;
    if (CHOICES[name]) {
      const options = CHOICES[name].includes(value) ? CHOICES[name] : [value, ...CHOICES[name]];
      control = h("select", { class: "field", "data-key": dataKey, onchange: (event) => { values[index] = event.target.value; } },
        options.map((option) => h("option", { value: option, selected: option === value }, option)));
    } else {
      const rows = Math.min(6, Math.max(2, Math.ceil(value.length / 90)));
      control = name === "ID"
        ? h("input", { class: "field", "data-key": dataKey, value })
        : h("textarea", { class: "field wide", rows, "data-key": dataKey, value });
      control.addEventListener("input", () => { values[index] = control.value; });
      control.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
        if (event.key === "Escape") { event.preventDefault(); closeAll(); }
      });
    }
    return h("label", { class: "edit-field" }, h("span", { text: name || `Column ${index + 1}` }), control);
  });
  return h("div", { class: "spec-box" },
    h("div", { class: "edit-grid" }, fields),
    h("div", { class: "edit-foot" },
      h("span", { class: "meta", text: "Saved and committed; the row's Last change and the change log note your edit." }),
      h("button", { class: "button", type: "button", onclick: closeAll }, "Cancel"),
      h("button", { class: "button primary", type: "button", onclick: submit }, "Save")));
}

function selectedClass(block) {
  return ui.selected === block.key ? " selected" : "";
}

function requirementCard(block) {
  const status = cell(block, "Status");
  const strength = cell(block, "Strength");
  const folded = block.columns
    .map((name, index) => [name, index])
    .filter(([name, index]) => !SHOWN_COLUMNS.has(name) && block.cells[index]);
  const editing = ui.editing === block.key;
  return h("div", { class: `req status-${slug(status)}${editing ? " editing" : ""}${selectedClass(block)}`, id: block.cells[0], "data-block": block.key },
    h("div", { class: "req-head" },
      h("a", { class: "req-id", href: `#${block.cells[0]}`, text: block.cells[0] }),
      h("div", { class: "req-text", html: cellHtml(block, "Requirement") }),
      actions(block)),
    h("div", { class: "req-meta" },
      h("span", { class: `chip strength-${slug(strength)}`, text: strength }),
      h("span", { class: `chip status status-${slug(status)}`, text: status }),
      h("span", { class: "req-origin", text: cell(block, "Origin") })),
    cell(block, "Comments") && h("p", { class: "req-note", html: cellHtml(block, "Comments") }),
    folded.length > 0 && h("details", { class: "req-more" },
      h("summary", { text: folded.map(([name]) => name).join(" · ") }),
      folded.map(([name, index]) => h("div", { class: "req-field" },
        h("span", { class: "req-label", text: name }), h("span", { html: block.cells_html[index] })))),
    editing && rowEditor(block),
    commentList(block.comments),
    commentBox(block));
}

function plainRow(block) {
  return h("div", { class: `req${selectedClass(block)}`, "data-block": block.key },
    h("div", { class: "req-head" },
      h("div", { class: "req-text" }, block.cells_html.map((html, index) =>
        h("span", { class: "plain-cell", title: block.columns[index] || "", html }))),
      actions(block)),
    ui.editing === block.key && rowEditor(block),
    commentList(block.comments),
    commentBox(block));
}

function proseBlock(block) {
  const editing = ui.editing === block.key;
  const content = block.kind === "heading"
    ? h(`h${Math.min(block.level, 3)}`, { id: slug(block.title), text: block.title })
    : h("div", { class: "prose", html: block.html });
  return h("div", { class: `block block-${block.kind}${editing ? " editing" : ""}${selectedClass(block)}`, "data-block": block.key },
    h("div", { class: "block-line" }, editing ? null : content, actions(block)),
    editing && proseEditor(block),
    commentList(block.comments),
    commentBox(block));
}

// Page

function statusCounts(blocks) {
  const counts = new Map();
  for (const block of blocks) {
    if (!isRequirement(block)) continue;
    const status = cell(block, "Status");
    counts.set(status, (counts.get(status) || 0) + 1);
  }
  return counts;
}

function renderSummary() {
  const counts = statusCounts(ui.spec.blocks);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const chip = (label, value, filter) => h("button", {
    class: `count filter${ui.filter === filter ? " on" : ""}`, type: "button",
    onclick: () => { ui.filter = ui.filter === filter ? null : filter; render(); window.scrollTo({ top: 0 }); },
  }, h("b", { text: value }), ` ${label}`);
  const statuses = [...counts.keys()].sort((a, b) => STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b));
  fill("summary", chip("requirements", total, null), statuses.map((status) => chip(status, counts.get(status), status)));
}

// Runs after renderDoc: a section the doc does not show (a status filter is on, or the whole
// file is open in the editor) stays listed but cannot be picked.
function renderToc() {
  const links = [];
  let open = null;
  for (const block of ui.spec.blocks) {
    if (block.kind === "heading" && block.level >= 2) {
      const id = slug(block.title);
      open = { count: 0, badge: h("span", { class: "open-count" }) };
      links.push(h("a", {
        class: block.level > 2 ? "sub" : "", href: `#${id}`, "data-section": id,
        "aria-disabled": document.getElementById(id) ? null : "true",
      }, h("span", { class: "toc-title", text: block.title }), open.badge));
    } else if (open && isRequirement(block) && !["Live", "Dropped"].includes(cell(block, "Status"))) {
      open.count += 1;
      open.badge.textContent = `${open.count} open`;
    }
  }
  if (!toc.links) {
    toc.links = h("div", { class: "toc-links" });
    toc.marker = h("span", { class: "toc-marker", "aria-hidden": "true" });
    toc.links.addEventListener("scroll", fadeTocEdges, { passive: true });
    toc.links.addEventListener("click", (event) => {
      if (event.target.closest("a[aria-disabled]")) event.preventDefault();
      else if (event.target.closest("a")) toc.quietUntil = performance.now() + 300;
    });
    toc.nav.replaceChildren(toc.links);
  }
  const left = toc.links.scrollLeft;
  toc.links.replaceChildren(toc.marker, ...links);
  toc.links.scrollLeft = left;
  fadeTocEdges();
  showSection(false);
}

// The chip row fades at an edge only where more chips wait beyond it.
function fadeTocEdges() {
  const row = toc.links;
  if (!row) return;
  row.classList.toggle("fade-start", row.scrollLeft > 1);
  row.classList.toggle("fade-end", row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}

// Marks the section in view: aria-current on its link, the marker beside it in the column,
// and on narrow screens its chip scrolled into the middle of the row.
function showSection(follow) {
  if (!toc.links) return;
  let current = null;
  for (const link of toc.links.querySelectorAll("a")) {
    if (ui.section && link.dataset.section === ui.section) {
      link.setAttribute("aria-current", "location");
      current = link;
    } else {
      link.removeAttribute("aria-current");
    }
  }
  const marker = toc.marker;
  if (!current) { marker.classList.remove("on"); return; }
  const place = `translateY(${current.offsetTop}px) scaleY(${current.offsetHeight})`;
  if (!marker.classList.contains("on")) {
    // Appearing: in place at once, then it fades in.
    marker.style.transition = "none";
    marker.style.transform = place;
    void marker.offsetWidth;
    marker.style.transition = "";
    marker.classList.add("on");
  } else {
    marker.style.transform = place;
  }
  if (!follow) return;
  const behavior = reducedMotion.matches ? "auto" : "smooth";
  if (narrow.matches) {
    const row = toc.links;
    row.scrollTo({ left: current.offsetLeft - (row.clientWidth - current.offsetWidth) / 2, behavior });
  } else {
    const nav = toc.nav;
    const top = current.offsetTop;
    if (top < nav.scrollTop || top + current.offsetHeight > nav.scrollTop + nav.clientHeight) {
      nav.scrollTo({ top: top - nav.clientHeight / 3, behavior });
    }
  }
}

// How much of the window's top the sticky header (and on narrow screens the chip row) covers.
// The CSS reads it for the chip row's place and for where a jump to a section lands.
function measureCover() {
  const header = document.querySelector(".top").offsetHeight;
  const strip = narrow.matches ? toc.nav.offsetHeight : 0;
  document.documentElement.style.setProperty("--spec-top", `${header}px`);
  document.documentElement.style.setProperty("--spec-cover", `${header + strip}px`);
  return header + strip;
}

// The section in view is the last heading above a line a third of the way down below the header.
// Any block entering or leaving the window re-checks it, however fast the page scrolled.
function watchSections() {
  if (toc.observer) toc.observer.disconnect();
  toc.observer = new IntersectionObserver(findSection);
  for (const el of document.querySelectorAll("#doc [data-block]")) toc.observer.observe(el);
}

function findSection() {
  const cover = measureCover();
  const line = cover + (window.innerHeight - cover) / 3;
  let current = "";
  for (const heading of document.querySelectorAll("#doc h2[id], #doc h3[id]")) {
    if (heading.getBoundingClientRect().top > line) break;
    current = heading.id;
  }
  if (current === ui.section) return;
  ui.section = current;
  showSection(true);
}

// On narrow screens the chip row tucks under the header while Fela reads down the page and
// comes back on the way up. A jump to a section leaves it where it is.
function tuckToc() {
  const y = window.scrollY;
  if (!narrow.matches || performance.now() < toc.quietUntil) { toc.lastY = y; return; }
  if (Math.abs(y - toc.lastY) < 12) return;
  toc.nav.classList.toggle("tucked", y > toc.lastY && y > 160);
  toc.lastY = y;
}

function renderBanner() {
  const banners = [];
  if (ui.moved) {
    banners.push(h("div", { class: "banner" },
      "The spec changed since you opened this. A part you edit still saves if that part did not change; ",
      h("button", { class: "link-button", type: "button", onclick: () => { ui.drafts.clear(); closeAll(); } }, "close and reload"), "."));
  }
  if (ui.spec && ui.spec.unplaced_comments.length) {
    banners.push(h("div", { class: "banner" },
      h("strong", { text: "Comments on parts that have changed since: " }),
      ui.spec.unplaced_comments.map((comment) => h("div", { class: "unplaced" },
        h("span", { class: "meta", "data-time": comment.created_at, text: `${ago(comment.created_at)}, on “${comment.quote.slice(0, 80)}”: ` }),
        h("span", { text: comment.text })))));
  }
  fill("banner", banners);
}

function renderDoc() {
  const blocks = ui.spec.blocks;
  const nodes = [];
  let group = null;
  const groupFor = (cls) => {
    if (!group || group.className !== cls) {
      group = h(cls === "spec-list" ? "ul" : "div", { class: cls });
      nodes.push(group);
    }
    return group;
  };
  const visible = ui.filter === null ? blocks : filtered(blocks);
  for (const block of visible) {
    if (block.kind === "row") {
      groupFor("req-list").append(isRequirement(block) ? requirementCard(block) : plainRow(block));
    } else if (block.kind === "item") {
      groupFor("spec-list").append(h("li", {}, proseBlock(block)));
    } else {
      group = null;
      nodes.push(proseBlock(block));
    }
  }
  if (ui.filter !== null && !visible.some(isRequirement)) nodes.push(h("p", { class: "note", text: `No requirement is ${ui.filter}.` }));
  fill("doc", nodes);
}

// With a status filter: the requirements with that status under their section headings.
function filtered(blocks) {
  const shown = [];
  let heading = null;
  for (const block of blocks) {
    if (block.kind === "heading") heading = block;
    if (isRequirement(block) && cell(block, "Status") === ui.filter) {
      if (heading && !shown.includes(heading)) shown.push(heading);
      shown.push(block);
    }
  }
  return shown;
}

function renderEditAll() {
  const key = "edit:all";
  const submit = (force) => {
    const text = ui.drafts.get(key);
    const version = force ? ui.latestVersion : ui.allVersion;
    save(() => api("PUT", "/api/spec", { version, text }), () => {
      ui.editing = null;
      ui.drafts.delete(key);
    });
  };
  fill("doc",
    h("div", { class: "spec-box edit-all" },
      textBox(key, ui.spec.text, 30, () => submit(false)),
      h("div", { class: "edit-foot" },
        h("span", { class: "meta", text: `The whole of ${ui.spec.path}. Saved and committed; the change log notes your edit.` }),
        ui.moved && h("button", { class: "button", type: "button", title: "Saves your text over the changes made since you opened the editor", onclick: () => submit(true) }, "Save over newer changes"),
        h("button", { class: "button", type: "button", onclick: closeAll }, "Cancel"),
        h("button", { class: "button primary", type: "button", onclick: () => submit(false) }, "Save"))));
}

function render() {
  if (!ui.spec) return;
  renderSummary();
  renderBanner();
  if (ui.editing === "all") renderEditAll();
  else renderDoc();
  renderToc();
  watchSections();
  const button = document.getElementById("edit-all");
  button.disabled = ui.editing === "all";
}

document.getElementById("edit-all").addEventListener("click", () => {
  if (!ui.spec) return;
  ui.editing = "all";
  ui.commenting = null;
  ui.allVersion = ui.spec.version;
  render();
  focusSoon("edit:all");
});

document.getElementById("doc").addEventListener("click", (event) => {
  if (event.target.closest("a, button, input, textarea, select, summary, .spec-box")) return;
  const el = event.target.closest("[data-block]");
  ui.selected = el ? el.dataset.block : null;
  for (const node of document.querySelectorAll("#doc .selected")) node.classList.remove("selected");
  if (el) el.classList.add("selected");
});

window.addEventListener("scroll", tuckToc, { passive: true });

// The header is solid; once the page scrolls under it, a hairline sets it off.
const specHeader = document.querySelector(".top");
function markScrolled() {
  specHeader.classList.toggle("scrolled", window.scrollY > 0);
}
window.addEventListener("scroll", markScrolled, { passive: true });
markScrolled();

const resized = new ResizeObserver(() => { measureCover(); fadeTocEdges(); showSection(false); });
resized.observe(document.querySelector(".top"));
resized.observe(toc.nav);
narrow.addEventListener("change", () => {
  toc.nav.classList.remove("tucked");
  measureCover();
  showSection(true);
});

load();
setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
