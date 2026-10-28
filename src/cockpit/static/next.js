// The redesign's preview (/next, SPEC VIEW-25), on Cockpit's live state and actions. One sidebar of every open
// item, one line a row, grouped by who moves next, stage or priority. The selected row opens into lines for its
// step and its sessions (1A); the pane shows the step page or a session's log with a box to write to it. Today's
// page at / stays as it is; merge and split (CONTROL-20/21) come once the server has them.
"use strict";
(() => {
  const POLL_MS = 5000;
  const LOG_MS = 5000;
  const SESSIONS_SHOWN = 3;
  const HISTORY_SHOWN = 6;
  const TOAST_MS = 6000;
  const $ = (selector) => document.querySelector(selector);
  const esc = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const plain = (html) => String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
  // Markdown's links as their words, for a line of an agent's text shown as plain text.
  const unlinked = (text) => String(text || "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*`]/g, "");
  const cap = (text) => (text ? text[0].toUpperCase() + text.slice(1) : "");

  const GROUPINGS = {
    ball: { name: "who moves next", key: (x) => x.ball, groups: [["you", "Your move"], ["agents", "With agents"], ["people", "Waiting for a person"],
      ["bots", "Waiting for a bot"], ["merge", "Waiting for a merge or release"], ["later", "Later"], ["nobody", "Nobody on it"]] },
    stage: { name: "stage", key: (x) => x.stage, groups: [["planning", "Planning"], ["building", "Building"], ["review", "In review"], ["dev", "On dev"],
      ["staging", "On staging"], ["prod", "On prod"], ["", "No stage"]] },
    priority: { name: "priority", key: (x) => x.priority, groups: [["urgent", "Urgent"], ["high", "High"], ["normal", "Normal"], ["low", "Low"]] },
  };
  const VERB = { decide: "decide", review: "review", read: "read", merge: "merge", approve: "approve", reply: "reply", try: "try", run: "run",
    complete: "finish", define: "define", allow: "allow" };

  const ui = {
    state: null, items: [], byId: new Map(), sel: null, view: "step", grouping: "ball", folded: new Set(), gone: new Map(),
    history: new Map(), lastStep: new Map(), log: null, logTimer: null, closing: false, drafts: new Map(), mode: "follow",
    selStep: null, held: new Set(),
  };
  // Unsent words live in the main page's draft store, under its keys, so they survive a reload and show on either page.
  const DRAFTS_KEY = "cockpit.drafts";
  try { ui.drafts = new Map(JSON.parse(localStorage.getItem(DRAFTS_KEY) || "[]")); } catch { /* storage blocked: drafts live in this tab */ }
  function keepDrafts() {
    try { localStorage.setItem(DRAFTS_KEY, JSON.stringify([...ui.drafts].filter(([, text]) => text))); } catch { /* storage blocked */ }
  }
  function setDraft(key, text) { ui.drafts.set(key, text); keepDrafts(); }
  function dropDraft(key) { ui.drafts.delete(key); keepDrafts(); }
  try {
    const kept = JSON.parse(localStorage.getItem("next:ui") || "{}");
    if (kept.grouping in GROUPINGS) ui.grouping = kept.grouping;
    ui.folded = new Set(kept.folded || []);
  } catch { /* storage blocked: defaults */ }
  const keepUi = () => {
    try { localStorage.setItem("next:ui", JSON.stringify({ grouping: ui.grouping, folded: [...ui.folded] })); } catch { /* storage blocked */ }
  };

  // ---- talking to Cockpit ----
  function answerOf({ response, data }) {
    if (response.status === 401) {
      location.href = "/auth/google";
      throw Object.assign(new Error("Signed out"), { status: 401 });
    }
    if (!response.ok) throw Object.assign(new Error(data.detail || `Cockpit answered ${response.status}`), { status: response.status });
    return data;
  }
  const request = (method, body) => ({ method, credentials: "same-origin", headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const read = async (path) => answerOf(await readThroughRestart(path, request("GET")));
  const send = async (path, body) => answerOf(await sendAction(path, request("POST", body), TRY_MS, null));

  // ---- the model: Cockpit's state as sidebar rows ----
  function age(at) {
    if (!at) return "";
    const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000));
    return minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} d`;
  }
  function when(at) {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return "";
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
  }
  function sessionOf(state, sessionId) {
    const s = state.sessions.find((x) => x.session_id === sessionId);
    if (!s) return { session_id: sessionId, short: sessionId.slice(0, 8), dot: "stopped", word: "stopped", name: "", provider: "claude" };
    const dot = s.working_now ? "working" : s.alive ? "idle" : "stopped";
    const word = s.working_now ? "working" : s.alive ? `idle ${age(s.last_agent_message_at || s.updated_at)}`.trim() : "stopped";
    return { session_id: sessionId, short: s.id || sessionId.slice(0, 8), dot, word, name: s.name || "", account: s.account || "", effort: s.effort || "", provider: s.provider || "claude" };
  }
  function model(state) {
    const now = Date.now();
    for (const [id, until] of ui.gone) if (until < now) ui.gone.delete(id);
    const shown = (step) => !ui.gone.has(step.id);
    const mine = new Map();
    [...state.queue, ...state.ready_next].filter(shown).forEach((step) => {
      // An item's first ranked step, unless the user has another of its steps open.
      if (!mine.has(step.item_id) || step.id === ui.selStep) mine.set(step.item_id, step);
    });
    const handed = new Map(state.with_agents.filter(shown).map((step) => [step.item_id, step]));
    const later = new Map(state.snoozed.filter(shown).map((step) => [step.item_id, step]));
    const lines = new Map(state.in_progress.map((p) => [p.item_id, p.line]));
    const goals = new Map(state.goals.map((g, n) => [g.id, n + 1]));
    const order = new Map([...state.queue, ...state.ready_next].map((step, n) => [step.item_id, n]));
    const items = [];
    for (const item of state.items) {
      if ((item.stage === "done" && !mine.has(item.id)) || item.archived || ui.gone.has(`item:${item.id}`)) continue;
      const step = mine.get(item.id) || null;
      const sessions = [...item.sessions, ...item.step_sessions.filter((id) => !item.sessions.includes(id))].map((id) => sessionOf(state, id));
      let ball = step ? "you" : item.ball === "you" ? "agents" : item.ball;
      if (!step && later.has(item.id) && ball !== "agents") ball = "later";
      if (!GROUPINGS.ball.groups.some(([k]) => k === ball)) ball = "nobody";
      const waits = (item.waiting_on || []).filter((w) => w.kind !== "agent").map((w) => w.who).join(", ");
      let dot, label;
      if (ball === "you") { dot = "you"; label = VERB[step.need.split(":")[0]] || "answer"; }
      else if (ball === "agents") { dot = sessions.some((s) => s.dot === "working") ? "working" : "idle"; label = age(item.last_agent_message_at || item.updated_at); }
      else if (ball === "later") { dot = "later"; label = `back ${when(later.get(item.id).snoozed_until)}`; }
      else if (ball === "nobody") { dot = "stopped"; label = item.stage || ""; }
      else { dot = "waiting"; label = waits || (item.stage ? `on ${item.stage}` : ""); }
      items.push({
        id: item.id, key: item.key, title: item.title, ball, dot, label, step, handed: handed.get(item.id) || null, later: later.get(item.id) || null,
        stage: item.stage || "", project: item.project || "", images: item.images, priority: item.priority || "normal", todo: !!item.todo, goal: goals.get(item.goal_id) || null,
        summary: item.summary || "", status: lines.get(item.id) || item.agent_summary || "", waits, sessions,
        links: [...(item.links || []), ...(item.pages || []).map((p) => ({ label: p.title, url: `/pages/${p.id}` }))],
        pull: (item.pull && item.pull.ref) || "", updated: item.updated_at || "", order: order.has(item.id) ? order.get(item.id) : 1e6,
      });
    }
    const rank = new Map(GROUPINGS.ball.groups.map(([k], n) => [k, n]));
    items.sort((a, b) => rank.get(a.ball) - rank.get(b.ball) || a.order - b.order || (b.updated > a.updated ? 1 : b.updated < a.updated ? -1 : 0));
    ui.items = items;
    ui.byId = new Map(items.map((x) => [x.id, x]));
  }

  // ---- the sidebar ----
  function list() {
    const grouping = GROUPINGS[ui.grouping];
    // A value the grouping has no group for (a stage of "done", say) goes in its last group.
    const known = new Set(grouping.groups.map(([key]) => key));
    const last = grouping.groups[grouping.groups.length - 1][0];
    const keyOf = (x) => (known.has(grouping.key(x)) ? grouping.key(x) : last);
    let html = "";
    for (const [key, name] of grouping.groups) {
      const xs = ui.items.filter((x) => keyOf(x) === key);
      if (!xs.length) continue;
      const folded = ui.folded.has(`${ui.grouping}:${key}`);
      html += `<div class="gh${key === "you" && ui.grouping === "ball" ? " you" : ""}${folded ? " folded" : ""}" data-g="${esc(key)}" role="button" tabindex="0" aria-expanded="${!folded}">`
        + `${esc(name)}<span class="n">${xs.length}</span></div><div class="grp">${xs.map(row).join("")}</div>`;
    }
    $("#list").innerHTML = html || `<p class="loading">Nothing open. Add a to-do with the + above.</p>`;
  }
  function row(x) {
    const sel = x.id === ui.sel;
    const up = x.priority === "high" || x.priority === "urgent" ? `<span class="up ${x.priority}" title="${x.priority} priority">▲</span>` : "";
    return `<div class="row ${x.dot}${sel ? " sel" : ""}" data-id="${x.id}" role="link" tabindex="-1"><span class="dot ${x.dot}"></span>`
      + `<span class="t">${up}${esc(x.title)}</span><span class="l">${esc(x.label)}</span></div>${sel ? kids(x) : ""}`;
  }
  function kids(x) {
    const stepWord = x.step ? "Step" : x.handed ? "Handed step" : x.later ? "Later step" : "Overview";
    let html = `<div class="kids"><div class="kid${ui.view === "step" ? " on" : ""}" data-view="step"><span class="glyph">${x.step ? "◆" : "◇"}</span>`
      + `<span>${stepWord}</span><span class="k"></span></div>`;
    x.sessions.slice(0, SESSIONS_SHOWN).forEach((s, n) => {
      html += `<div class="kid${ui.view === `s${n}` ? " on" : ""}" data-view="s${n}"><span class="dot ${s.dot}"></span>`
        + `<span>${esc(s.name || `Session ${s.short}`)}</span><span class="k">${esc(s.word.replace("idle ", ""))}</span></div>`;
    });
    if (x.sessions.length > SESSIONS_SHOWN) html += `<div class="kid"><span></span><span class="k">${x.sessions.length - SESSIONS_SHOWN} older sessions</span><span></span></div>`;
    return `${html}</div>`;
  }

  // ---- the pane ----
  function pane(keepScroll) {
    const x = ui.byId.get(ui.sel);
    const el = $("#pane");
    if (!x) {
      el.innerHTML = `<p class="empty">${ui.items.length ? "Pick an item on the left." : ""}</p>`;
      ui.paneHtml = null;
      ui.shown = null;
      return;
    }
    const top = el.scrollTop;
    const focused = document.activeElement && document.activeElement.closest("#pane textarea");
    if (focused) return; // the user is writing: the next change waits for the box to lose focus
    const s = ui.view === "step" ? null : x.sessions[+ui.view.slice(1)];
    if (ui.view !== "step" && !s) { ui.view = "step"; pane(keepScroll); return; }
    const html = s ? session(x, s) : doc(x);
    // The pane's buttons act on what it shows: while a box has focus the model moves on but the pane does not.
    ui.shown = { x, s };
    if (!s && x.step) holdStep(x.step);
    // A poll that changed nothing on the pane leaves it as it is, with its open sections and scroll.
    if (html === ui.paneHtml && keepScroll) return;
    const open = [...el.querySelectorAll("details")].map((d) => d.open);
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    el.innerHTML = html;
    ui.paneHtml = html;
    if (keepScroll) el.querySelectorAll("details").forEach((d, n) => { if (open[n]) d.open = true; });
    if (!s) el.scrollTop = keepScroll ? top : 0;
    else el.scrollTop = keepScroll && !atEnd ? top : el.scrollHeight;
    restoreDrafts();
  }
  function ctx(x) {
    const bits = [`<span class="it">${esc(x.title)}</span>`];
    if (x.step) bits.push(`<span class="need">${esc(cap(x.label))}</span>`);
    if (x.todo) bits.push("To-do");
    if (x.goal) bits.push(`Priority ${x.goal}`);
    if (x.stage) bits.push(esc(cap(x.stage)));
    if (x.step && x.step.size) bits.push(esc(cap(x.step.size)));
    if (x.pull) bits.push(esc(x.pull));
    return `<div class="ctx"><button class="back" data-act="back" type="button">← All work</button>${bits.map((b) => `<span>${b}</span>`).join("")}</div>`;
  }
  function historyPart(x, first) {
    const got = ui.history.get(x.id);
    if (!got || !got.lines.length) return "";
    const shown = got.lines.slice(-HISTORY_SHOWN);
    const more = got.lines.length - shown.length;
    return `<section class="part hist${first ? " first" : ""}" aria-label="So far"><span class="sect-k">So far</span><ol>`
      + shown.map((l) => `<li><time datetime="${esc(l.at)}">${esc(when(l.at))}</time><span>${esc(l.text)}</span></li>`).join("")
      + `</ol>${more ? `<div class="more">${more} earlier</div>` : ""}</section>`;
  }
  // The item's images that the step's text does not already show as figures.
  function imagesPart(x, s) {
    const html = [s.body_html, ...s.details.map((d) => d.body_html)].join("");
    const figures = new Set([...html.matchAll(/src="\/api\/item-images\/(\d+)"/g)].map((m) => Number(m[1])));
    const rest = x.images.filter((image) => !figures.has(image.id));
    if (!rest.length) return "";
    return `<div class="part thumbs">${rest.map((image) => `<a href="/api/item-images/${image.id}" target="_blank" rel="noopener"><img src="/api/item-images/${image.id}" alt=""></a>`).join("")}</div>`;
  }
  // A command to run or a rule to allow: shown in full; the press is on today's page until the preview has its own.
  function actionPart(s) {
    if (s.command) {
      return `<div class="part"><span class="sect-k">Run asks to run, in ${esc(s.command.cwd)}</span><p class="prose">${esc(s.command.explain)}</p>`
        + `<pre class="cmd">${esc(s.command.run)}</pre><a class="btn" href="/">Run it on today's Cockpit page</a></div>`;
    }
    if (s.permission) {
      return `<div class="part"><span class="sect-k">Allow adds this rule to the ${esc(s.permission.list)} list</span><pre class="cmd">${esc(s.permission.rule)}</pre>`
        + `<a class="btn" href="/">Allow it on today's Cockpit page</a></div>`;
    }
    return "";
  }
  function linksPart(x) {
    if (!x.links.length) return "";
    return `<div class="part links">${x.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join("")}</div>`;
  }
  function taskPart(x) {
    const rows = [["Status", esc(x.status) || "—"], ["Waiting on", esc(x.waits) || "—"], ["Stage", esc(cap(x.stage)) || "—"], ["Priority", esc(cap(x.priority))],
      ["Sessions", x.sessions.slice(0, SESSIONS_SHOWN).map((s, n) => `<a href="#" data-view="s${n}">${esc(s.name || `Session ${s.short}`)}</a>`).join(", ") || "none"]];
    return `<details class="part task"><summary>The task: note, status, priority, sessions</summary><div class="in"><dl>`
      + rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("") + `</dl>${x.summary ? `<p class="prose">${esc(x.summary)}</p>` : ""}</div></details>`;
  }
  function doc(x) {
    const s = x.step;
    if (!s) return overview(x);
    const busy = ui.closing ? `<div class="why-close"><label class="sect-k" for="close-why">Why close “${esc(x.title)}”? The whole item closes, with its steps.</label>`
      + `<textarea class="field" id="close-why" data-draft="close:${x.id}" placeholder="One line, for the session and the history"></textarea>`
      + `<div class="acts"><button class="btn pri" type="button" data-act="close-go">Close the item</button><button class="btn" type="button" data-act="close-cancel">Cancel</button></div></div>` : "";
    return `<article class="doc">${ctx(x)}<h1 class="ask">${s.ask_html}</h1>${s.why_html ? `<p class="why">${s.why_html}</p>` : ""}`
      + `<p class="reasons">${esc((s.rank_chips || []).join(", "))}</p>`
      + historyPart(x, true)
      + (s.body_html ? `<div class="part prose">${s.body_html}</div>` : "")
      + (s.draft_html ? `<div class="part"><span class="sect-k">Draft</span><div class="prose">${s.draft_html}</div></div>` : "")
      + (s.details && s.details.length ? `<div class="part dets">${s.details.map((d) => `<details><summary>${esc(d.title)}</summary><div class="prose">${d.body_html || esc(d.body)}</div></details>`).join("")}</div>` : "")
      + imagesPart(x, s) + actionPart(s)
      + linksPart(x)
      + `<div class="part"><div class="answers">${(s.answers || []).map((a, n) => `<button class="ans" data-ans="${n}" type="button"><span class="n">${n + 1}</span>`
        + `<span>${esc(a.text)}${a.closes ? `<span class="c">Closes the task</span>` : ""}</span></button>`).join("")}</div>`
      + `<div class="tail"><button type="button" class="done" data-act="done">Task done</button><button type="button" data-act="later">Later, tomorrow 08:00</button>`
      + `<button type="button" class="done" data-act="close">Close the item</button></div>${busy}`
      + `<div class="reply"><textarea class="field" data-draft="msg:step:${s.id}" placeholder="Or reply in your own words"></textarea>`
      + `<div class="rbar"><span>Goes to ${esc(targetName(x, s))}</span><button class="btn pri send" type="button" data-act="reply">Send</button></div></div></div>`
      + taskPart(x) + `</article>`;
  }
  function targetName(x, step) {
    const id = step.target && step.target.session_id;
    const s = id && (x.sessions.find((y) => y.session_id === id) || sessionOf(ui.state, id));
    return s ? s.name || `Session ${s.short}` : `a new session in ${checkoutOf(x).split("/").pop()}`;
  }
  // The checkout a new session for the item starts in: the one named like its project, else the first, as on today's page.
  function checkoutOf(x) {
    const checkouts = ui.state.checkouts;
    return checkouts.find((c) => x && x.project && c.split("/").pop() === x.project) || checkouts[0];
  }
  function overview(x) {
    let html = `<article class="doc">${ctx(x)}<h1 class="title">${esc(x.title)}</h1>`;
    if (x.handed) {
      html += `<div class="handed"><span class="sect-k">You handed this to ${esc(targetName(x, x.handed))}</span>${x.handed.ask_html}`
        + (x.handed.handoff && x.handed.handoff.text ? `<p class="sent-note">Your message: ${esc(clip(x.handed.handoff.text, 400))}</p>` : "") + `</div>`;
    } else if (x.later) {
      html += `<div class="handed"><span class="sect-k">Snoozed until ${esc(when(x.later.snoozed_until))}</span>${x.later.ask_html}`
        + `<div class="acts"><button class="btn" type="button" data-act="wake">Bring it back now</button></div></div>`;
    } else {
      const last = ui.lastStep.get(x.id);
      if (last) html += `<p class="status"><span class="sect-k">Last step${last.closed_at ? `, closed ${esc(when(last.closed_at))}` : ""}</span>${esc(unlinked(last.ask))}</p>`;
    }
    if (x.status) html += `<p class="status"><span class="sect-k">Latest from the session</span>${esc(x.status)}</p>`;
    if (x.waits) html += `<p class="status"><span class="sect-k">Waiting on</span>${esc(x.waits)}</p>`;
    if (x.summary && x.summary !== x.status) html += `<p class="status"><span class="sect-k">Note</span>${esc(x.summary)}</p>`;
    html += historyPart(x, false) + linksPart(x);
    const to = x.sessions[0];
    html += `<div class="part reply"><textarea class="field" data-draft="msg:item:${x.id}" placeholder="Write to ${esc(to ? to.name || `Session ${to.short}` : "this item")}"></textarea>`
      + `<div class="rbar"><span>${to ? `Goes to ${esc(to.name || `Session ${to.short}`)}; it reads it at its next turn.` : `No session yet: Cockpit starts one in ${esc(checkoutOf(x).split("/").pop())}.`}</span>`
      + `<button class="btn pri send" type="button" data-act="message">Send</button></div></div>`;
    return `${html}${taskPart(x)}</article>`;
  }
  function session(x, s) {
    const log = ui.log && ui.log.session_id === s.session_id ? ui.log : null;
    let body = "";
    let calls = [];
    const flush = () => { if (calls.length) { body += `<div class="tools">${calls.join("")}</div>`; calls = []; } };
    for (const p of log ? log.parts : []) {
      if (p.kind === "call") {
        const inside = (p.text ? `<pre class="in">${esc(p.text)}</pre>` : "") + (p.result ? `<pre class="out">${esc(p.result)}</pre>` : "");
        calls.push(`<details${p.error ? ' class="err"' : ""}><summary><span class="tn">${esc(p.tool_name)}</span><span class="tt">${esc(p.title || "")}</span></summary>${inside}</details>`);
        continue;
      }
      flush();
      if (p.kind === "instruction") {
        const you = !p.author || p.author === "You";
        body += `<div class="t-me${you ? "" : " other"}"><span class="who">${esc(p.author || "You")}${p.at ? `, ${esc(when(p.at))}` : ""}</span>${esc(clip(p.text, 4000))}</div>`;
      } else body += `<div class="t-ag prose">${p.html}</div>${p.at ? `<div class="t-time">${esc(when(p.at))}</div>` : ""}`;
    }
    flush();
    for (const chat of (ui.state.side_chats || []).filter((c) => c.item_id === x.id && c.session_id === s.session_id)) {
      body += `<div class="t-aside"><span class="k">Asked aside; a copy of this session answered, the session did not see it</span><div class="q">${esc(chat.question)}</div>`
        + `<div class="a">${chat.state === "asking" ? "A copy is reading…" : chat.state === "failed" ? esc(`No answer: ${chat.error}`) : `<div class="prose">${chat.answer_html || ""}</div>`}</div></div>`;
    }
    if (s.dot === "working") body += `<div class="t-work"><span class="dot working"></span>Working</div>`;
    const counted = log ? `its last ${log.parts.length} messages and tool calls` : "loading…";
    const aside = ui.mode === "aside";
    return `<div class="sess"><div class="shead"><button class="back" data-act="back" type="button">← All work</button><span class="dot ${s.dot}"></span>`
      + `<b>${esc(s.name || `Session ${s.short}`)}</b><span>${esc(s.word)}</span>${s.account ? `<span>${esc(s.account)} account</span>` : ""}`
      + `<span>for ${esc(x.title)}</span><span>${counted}</span></div>`
      + `<div class="log" id="log">${s.provider === "codex" ? `<p class="empty">This is a Codex session; the preview shows only Claude sessions' logs so far.</p>`
        : body || (log ? `<p class="empty">Nothing in this session yet.</p>` : "")}</div>`
      + `<div class="composer"><textarea class="field" id="msg" data-draft="msg:session:${s.session_id}" placeholder="Write to ${esc(s.name || `Session ${s.short}`)}"></textarea><div class="cbar">`
      + `<button class="mode${aside ? "" : " on"}" data-mode="follow" type="button">Follow-up</button><button class="mode${aside ? " on" : ""}" data-mode="aside" type="button">Ask aside</button>`
      + `<span class="hint">${aside ? "A copy of the session answers here; the session itself is not interrupted." : "The session reads it at its next turn."}</span>`
      + `<button class="btn pri send" data-act="send" type="button">Send</button></div></div></div>`;
  }

  // Drafts survive the page's redraws (every poll redraws the pane while no box has focus).
  function saveDraft(box) { if (box.dataset.draft) setDraft(box.dataset.draft, box.value); }
  function restoreDrafts() {
    document.querySelectorAll("#pane [data-draft]").forEach((box) => { const kept = ui.drafts.get(box.dataset.draft); if (kept) box.value = kept; });
  }

  // ---- loading ----
  let polling = null;
  async function refresh() {
    try {
      ui.state = await read("/api/state");
    } catch (error) {
      logError("next: state", error);
      return;
    }
    model(ui.state);
    if (ui.sel === null || !ui.byId.has(ui.sel)) ui.sel = ui.items.length ? ui.items[0].id : null;
    render(true);
    loadExtras(ui.byId.get(ui.sel));
  }
  function poll() {
    clearTimeout(polling);
    polling = setTimeout(async () => { if (!document.hidden) await refresh(); poll(); }, POLL_MS);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  // The item's history and its last closed step, fetched when the item is opened or has changed since.
  async function loadExtras(x) {
    if (!x) return;
    const got = ui.history.get(x.id);
    if (!got || got.updated !== x.updated) {
      ui.history.set(x.id, { updated: x.updated, lines: got ? got.lines : [] });
      try {
        const h = await read(`/api/items/${x.id}/history`);
        const lines = h.story && h.story.lines ? h.story.lines
          : (h.entries || []).flatMap((e) => [
            e.you && (e.you.summary || e.you.text) ? { at: e.at, text: `You: ${clip(e.you.summary || e.you.text, 240)}` } : null,
            e.answer && (e.answer.summary || e.answer.text) ? { at: e.answer.at || e.at, text: clip(e.answer.summary || e.answer.text, 240) } : null,
          ]).filter(Boolean);
        ui.history.set(x.id, { updated: x.updated, lines });
        if (ui.sel === x.id && ui.view === "step") pane(true);
      } catch (error) { logError("next: history", error); }
    }
    if (!x.step && !x.handed && !x.later && !ui.lastStep.has(x.id)) {
      try {
        const full = await read(`/api/items?key=${encodeURIComponent(x.key)}`);
        const steps = (full.steps || []).slice().sort((a, b) => ((b.closed_at || b.updated_at || "") > (a.closed_at || a.updated_at || "") ? 1 : -1));
        ui.lastStep.set(x.id, steps[0] || null);
        if (ui.sel === x.id && ui.view === "step") pane(true);
      } catch (error) { logError("next: item", error); }
    }
  }
  async function loadLog() {
    clearTimeout(ui.logTimer);
    const x = ui.byId.get(ui.sel);
    const s = x && ui.view !== "step" && x.sessions[+ui.view.slice(1)];
    if (!s || s.provider === "codex") return;
    try {
      const got = await read(`/api/sessions/${encodeURIComponent(s.session_id)}/log`);
      const same = ui.log && ui.log.session_id === s.session_id && ui.log.total === got.total;
      ui.log = { session_id: s.session_id, ...got };
      if (!same && ui.sel === x.id && ui.view !== "step") pane(true);
    } catch (error) { logError("next: session log", error); }
    ui.logTimer = setTimeout(() => { if (!document.hidden) loadLog(); else ui.logTimer = setTimeout(loadLog, LOG_MS); }, LOG_MS);
  }

  function render(keepScroll) { list(); pane(keepScroll); }
  // The step the user reads stays the item's shown step, and a queued one keeps its place in the queue (SPEC NEXT-16).
  function holdStep(step) {
    ui.selStep = step.id;
    if (!step.queued_at || ui.held.has(step.id)) return;
    ui.held.add(step.id);
    send(`/api/steps/${step.id}/hold`).catch((error) => { ui.held.delete(step.id); logError("next: hold", error); });
  }
  function select(id, view) {
    const x = ui.byId.get(id);
    if (!x) return;
    if (document.activeElement && document.activeElement.closest("#pane")) document.activeElement.blur();
    const changed = id !== ui.sel;
    ui.sel = id;
    // An item an agent works on opens on its session; everything else on its step.
    ui.view = view || (!changed ? ui.view : !x.step && x.ball === "agents" && x.sessions.length ? "s0" : "step");
    ui.closing = false;
    if (changed) ui.log = null;
    render(false);
    $("#app").classList.add("show");
    const r = document.querySelector(`.row[data-id="${id}"]`);
    if (r) r.scrollIntoView({ block: "nearest" });
    loadExtras(x);
    if (ui.view !== "step") loadLog(); else clearTimeout(ui.logTimer);
  }
  function nextYou(fromId) {
    const ys = ui.items.filter((y) => y.id !== fromId && y.ball === "you");
    const to = ys[0] || ui.items.find((y) => y.id !== fromId);
    if (to) select(to.id); else { ui.sel = null; render(false); }
  }

  // ---- the notice at the bottom ----
  let toastTimer = null;
  let toastUndo = null;
  let toastGone = null;
  function toast(text, undo, gone) {
    endToast(false);
    $("#toast-t").textContent = text;
    toastUndo = undo || null;
    toastGone = gone || null;
    $("#toast-undo").hidden = !undo;
    $("#toast-undo").textContent = (undo && undo.label) || "Undo";
    $("#toast").classList.add("on");
    toastTimer = setTimeout(() => endToast(false), TOAST_MS);
  }
  function endToast(undone) {
    clearTimeout(toastTimer);
    $("#toast").classList.remove("on");
    const gone = toastGone;
    toastUndo = null;
    toastGone = null;
    if (!undone && gone) gone();
  }
  $("#toast-undo").addEventListener("click", () => {
    const undo = toastUndo;
    endToast(true);
    if (undo) undo.run();
  });
  const failed = (what, error) => { logError(`next: ${what}`, error); toast(`${what}: ${error.message}`); refresh(); };
  const hide = (key) => ui.gone.set(key, Date.now() + 60000);
  const unhide = (key) => ui.gone.delete(key);

  // ---- actions on a step ----
  // A message from a step is held by Cockpit while the notice shows (Take back stops it), released once it goes.
  // `draftKey`: the box the text came from, given the text back when the server refuses it; null for an answer button.
  async function handOff(x, step, text, draftKey) {
    if (draftKey) dropDraft(draftKey);
    hide(step.id);
    model(ui.state);
    nextYou(x.id);
    const name = targetName(x, step);
    let message = null;
    const sending = send(`/api/steps/${step.id}/hand-off`, step.target && step.target.session_id ? { text, session_id: step.target.session_id } : { text, new_cwd: checkoutOf(x) })
      .then((m) => { message = m; return true; }, (error) => { unhide(step.id); if (draftKey) setDraft(draftKey, text); failed(`Not sent to ${name}`, error); return false; });
    toast(`Sent to ${name}; the step comes back only if it needs you`,
      { label: "Take back", run: async () => {
        if (!(await sending)) return;
        try { await send(`/api/steps/${step.id}/return`, {}); } catch (error) { failed("Not taken back", error); return; }
        unhide(step.id); setDraft(`msg:step:${step.id}`, text); await refresh(); select(x.id, "step");
      } },
      async () => {
        if (!(await sending) || !message) return;
        try { await send(`/api/messages/${message.id}/release`); } catch (error) { failed("Not sent yet; Cockpit sends it itself within a minute", error); }
        refresh();
      });
  }
  async function finish(x, step, how, answerText, reason, draftKey) {
    if (draftKey) dropDraft(draftKey);
    hide(step.id);
    hide(`item:${x.id}`);
    model(ui.state);
    nextYou(x.id);
    let outcome = null;
    const sending = send(`/api/items/${x.id}/finish`, { step_id: step.id, how, answer: answerText, reason, session_id: (step.target && step.target.session_id) || null })
      .then((o) => { outcome = o; return true; }, (error) => { unhide(step.id); unhide(`item:${x.id}`); if (draftKey) setDraft(draftKey, reason); failed(how === "complete" ? "Not completed" : "Not closed", error); return false; });
    toast(`${how === "complete" ? "Completed" : "Closed"}: ${x.title}`,
      { label: "Undo", run: async () => {
        if (!(await sending)) return;
        try { await send(`/api/items/${x.id}/reopen`); } catch (error) { failed("Not undone", error); return; }
        unhide(step.id); unhide(`item:${x.id}`); await refresh(); select(x.id, "step");
      } },
      async () => {
        if (!(await sending) || !outcome || !outcome.message) return;
        try { await send(`/api/messages/${outcome.message.id}/release`); } catch (error) { logError("next: release", error); }
      });
  }
  async function snooze(x, step) {
    const until = new Date();
    until.setDate(until.getDate() + 1);
    until.setHours(8, 0, 0, 0);
    hide(step.id);
    model(ui.state);
    nextYou(x.id);
    const sending = send(`/api/steps/${step.id}/snooze`, { until: until.toISOString().replace(/\.\d+Z$/, "Z") })
      .then(() => true, (error) => { unhide(step.id); failed("Not snoozed", error); return false; });
    sending.then(() => setTimeout(refresh, 300));
    toast(`“${clip(x.title, 40)}” comes back tomorrow at 08:00`, { label: "Undo", run: async () => {
      if (!(await sending)) return;
      try { await send(`/api/steps/${step.id}/snooze`, { until: null }); } catch (error) { failed("Not undone", error); return; }
      unhide(step.id); await refresh(); select(x.id, "step");
    } });
  }
  async function wake(x) {
    try { await send(`/api/steps/${x.later.id}/snooze`, { until: null }); } catch (error) { failed("Not brought back", error); return; }
    await refresh();
    select(x.id, "step");
  }
  async function message(x, s, text) {
    const target = { item_id: x.id, step_id: null, session_id: s ? s.session_id : null, new_cwd: s ? null : checkoutOf(x) };
    try { await send("/api/messages", { text, target }); } catch (error) { failed("Not sent", error); return false; }
    toast(`Sent to ${s ? s.name || `Session ${s.short}` : "the item"}`);
    refresh();
    return true;
  }
  async function askAside(x, s, text) {
    try { await send(`/api/items/${x.id}/side-chat`, { session_id: s.session_id, text }); } catch (error) { failed("Not asked", error); return false; }
    toast("Asked a copy of the session; its answer shows here");
    refresh();
    return true;
  }
  async function addTodo(text) {
    let item;
    try { item = await send("/api/items/add", { text, part: null, pinned: false }); } catch (error) {
      failed("Not added", error);
      openPalette("add");
      $("#pal-in").value = text;
      palList();
      return;
    }
    try {
      await send("/api/messages", { text: item.summary, target: { item_id: item.id, step_id: null, session_id: null, new_cwd: checkoutOf(null) } });
    } catch (error) {
      failed("Added, but its session did not start; the sweeper starts it", error);
      return;
    }
    await refresh();
    if (ui.byId.has(item.id)) select(item.id, "step");
    toast("Added; a session starts on it, and the first step asks you to define it and set its priority");
  }

  // ---- events ----
  $("#list").addEventListener("click", (e) => {
    const gh = e.target.closest(".gh");
    if (gh) {
      const k = `${ui.grouping}:${gh.dataset.g}`;
      if (ui.folded.has(k)) ui.folded.delete(k); else ui.folded.add(k);
      keepUi();
      list();
      return;
    }
    const kid = e.target.closest(".kid[data-view]");
    if (kid) { select(ui.sel, kid.dataset.view); return; }
    const r = e.target.closest(".row");
    if (r) select(+r.dataset.id);
  });
  $("#list").addEventListener("keydown", (e) => {
    const gh = e.target.closest(".gh");
    if (gh && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); gh.click(); }
  });
  $("#pane").addEventListener("input", (e) => { if (e.target.matches("[data-draft]")) saveDraft(e.target); });
  $("#pane").addEventListener("focusout", () => setTimeout(() => { if (!document.activeElement || !document.activeElement.closest("#pane textarea")) pane(true); }, 0));
  $("#pane").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && e.target.matches("textarea")) {
      e.preventDefault();
      const go = e.target.closest(".reply, .composer, .why-close").querySelector("[data-act]");
      if (go) go.click();
    }
  });
  $("#pane").addEventListener("click", (e) => {
    if (!ui.shown) return;
    const { x, s } = ui.shown;
    const v = e.target.closest("[data-view]");
    if (v) { e.preventDefault(); select(x.id, v.dataset.view); return; }
    const a = e.target.closest(".ans");
    if (a) {
      const step = x.step;
      const answer = step.answers[+a.dataset.ans];
      a.classList.add("chosen");
      a.closest(".answers").classList.add("sent");
      setTimeout(() => (answer.closes ? finish(x, step, "complete", answer.text, "", null) : handOff(x, step, answer.text, null)), 260);
      return;
    }
    const m = e.target.closest("[data-mode]");
    if (m) { ui.mode = m.dataset.mode; const box = $("#msg"); if (box) saveDraft(box); pane(true); $("#msg") && $("#msg").focus(); return; }
    const act = e.target.closest("[data-act]");
    if (act && actions[act.dataset.act]) actions[act.dataset.act](x, act, s);
  });
  const boxText = (selector) => { const box = $(selector); return box ? box.value.trim() : ""; };
  // Clears a box and its draft once its text was sent, unless the user has written more since.
  function sent(selector, draftKey, text) {
    const box = $(selector);
    if (box && box.value.trim() === text) box.value = "";
    if ((ui.drafts.get(draftKey) || "").trim() === text) dropDraft(draftKey);
  }
  const actions = {
    back() { $("#app").classList.remove("show"); },
    done(x) { finish(x, x.step, "complete", null, "", null); },
    later(x) { snooze(x, x.step); },
    close() { ui.closing = true; pane(true); $("#close-why").focus(); },
    "close-cancel"() { ui.closing = false; pane(true); },
    "close-go"(x) {
      const reason = boxText("#close-why");
      if (!reason) { $("#close-why").focus(); return; }
      ui.closing = false;
      finish(x, x.step, "close", null, reason, `close:${x.id}`);
    },
    reply(x) {
      const text = boxText(".reply textarea");
      if (!text) { $(".reply textarea").focus(); return; }
      handOff(x, x.step, text, `msg:step:${x.step.id}`);
    },
    wake(x) { wake(x); },
    async message(x, button) {
      const text = boxText(".reply textarea");
      if (!text) { $(".reply textarea").focus(); return; }
      button.disabled = true;
      if (await message(x, x.sessions[0] || null, text)) sent(".reply textarea", `msg:item:${x.id}`, text);
      button.disabled = false;
    },
    async send(x, button, s) {
      const text = boxText("#msg");
      if (!s || !text) { $("#msg").focus(); return; }
      button.disabled = true;
      const ok = ui.mode === "aside" ? await askAside(x, s, text) : await message(x, s, text);
      if (ok) sent("#msg", `msg:session:${s.session_id}`, text);
      button.disabled = false;
      loadLog();
    },
  };

  // ---- find and add ----
  let palette = null;
  let palHi = 0;
  function openPalette(mode) {
    palette = mode;
    palHi = 0;
    $("#pal-head").textContent = mode === "add" ? "New to-do: write it roughly; the first step asks you to define it and set its priority" : "Find an item";
    $("#pal-in").value = "";
    $("#pal-in").placeholder = mode === "add" ? "What should be done?" : "Type to filter";
    $("#palette").hidden = false;
    palList();
    $("#pal-in").focus();
  }
  function closePalette() { $("#palette").hidden = true; palette = null; }
  function palMatches() {
    const q = $("#pal-in").value.toLowerCase();
    return ui.items.filter((x) => x.title.toLowerCase().includes(q) || x.summary.toLowerCase().includes(q)).slice(0, 12);
  }
  function palList() {
    if (palette === "add") {
      $("#pal-list").innerHTML = `<li class="hi"><span></span><span>${esc($("#pal-in").value || "Type what you want done")}</span><span class="l">Enter adds it</span></li>`;
      return;
    }
    const xs = palMatches();
    palHi = Math.min(palHi, Math.max(0, xs.length - 1));
    $("#pal-list").innerHTML = xs.map((x, n) => `<li data-id="${x.id}" class="${n === palHi ? "hi" : ""}"><span class="dot ${x.dot}"></span><span>${esc(x.title)}</span><span class="l">${esc(x.label)}</span></li>`).join("");
  }
  $("#pal-in").addEventListener("input", () => { palHi = 0; palList(); });
  $("#pal-in").addEventListener("keydown", (e) => {
    const lis = [...document.querySelectorAll("#pal-list li")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); palHi = (palHi + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % Math.max(1, lis.length); palList(); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (palette === "add") { const text = $("#pal-in").value.trim(); if (text) { closePalette(); addTodo(text); } }
      else if (lis[palHi]) { const id = +lis[palHi].dataset.id; closePalette(); select(id); }
    } else if (e.key === "Escape") closePalette();
  });
  $("#pal-list").addEventListener("click", (e) => {
    const li = e.target.closest("li");
    if (!li) return;
    if (palette === "add") { const text = $("#pal-in").value.trim(); if (text) { closePalette(); addTodo(text); } return; }
    if (li.dataset.id) { closePalette(); select(+li.dataset.id); }
  });
  $("#palette").addEventListener("click", (e) => { if (e.target.id === "palette") closePalette(); });
  $("#b-search").addEventListener("click", () => openPalette("find"));
  $("#b-add").addEventListener("click", () => openPalette("add"));
  $("#b-group").addEventListener("click", () => {
    const ks = Object.keys(GROUPINGS);
    ui.grouping = ks[(ks.indexOf(ui.grouping) + 1) % ks.length];
    keepUi();
    groupLabel();
    list();
  });
  function groupLabel() { $("#b-group").textContent = `Grouped by ${GROUPINGS[ui.grouping].name}`; }
  try { const t = localStorage.getItem("next:theme"); if (t) document.documentElement.dataset.theme = t; } catch { /* storage blocked */ }
  $("#b-theme").addEventListener("click", () => {
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const now = document.documentElement.dataset.theme || (dark ? "dark" : "light");
    document.documentElement.dataset.theme = now === "dark" ? "light" : "dark";
    try { localStorage.setItem("next:theme", document.documentElement.dataset.theme); } catch { /* storage blocked */ }
  });

  // Hover a row for a moment: what it asks, and where it stands.
  let hovTimer = null;
  $("#list").addEventListener("mouseover", (e) => {
    const r = e.target.closest(".row");
    clearTimeout(hovTimer);
    $("#hov").hidden = true;
    if (!r) return;
    hovTimer = setTimeout(() => {
      const x = ui.byId.get(+r.dataset.id);
      if (!x || x.id === ui.sel) return;
      const step = x.step || x.handed || x.later;
      $("#hov").innerHTML = `<b>${esc(x.title)}</b>`
        + (step ? `<span class="k">${x.step ? "Asks you" : x.handed ? "You handed it" : "Snoozed"}</span>${esc(clip(plain(step.ask_html), 200))}` : "")
        + (x.status ? `<span class="k">Where it stands</span>${esc(clip(x.status, 220))}` : "");
      const b = r.getBoundingClientRect();
      $("#hov").style.left = `${b.right + 10}px`;
      $("#hov").style.top = `${Math.max(8, Math.min(b.top - 8, innerHeight - 220))}px`;
      $("#hov").hidden = false;
    }, 650);
  });
  $("#list").addEventListener("mouseleave", () => { clearTimeout(hovTimer); $("#hov").hidden = true; });

  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, [contenteditable]") || !$("#palette").hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    const ids = [...document.querySelectorAll(".row")].map((r) => +r.dataset.id);
    const i = ids.indexOf(ui.sel);
    const x = ui.byId.get(ui.sel);
    if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); if (ids.length) select(ids[Math.min(ids.length - 1, i + 1)]); }
    else if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); if (ids.length) select(ids[Math.max(0, i - 1)]); }
    else if (e.key === "s" && x && x.sessions.length) select(x.id, ui.view === "step" ? "s0" : "step");
    else if (e.key === "/") { e.preventDefault(); openPalette("find"); }
    else if (e.key === "n") { e.preventDefault(); openPalette("add"); }
    else if (/^[1-9]$/.test(e.key) && ui.view === "step") { const b = document.querySelector(`.ans[data-ans="${+e.key - 1}"]`); if (b) b.click(); }
    else if (e.key === "Escape") { $("#hov").hidden = true; if (ui.closing) actions["close-cancel"](); }
  });

  async function start() {
    groupLabel();
    await refresh();
    const prios = ui.state ? ui.state.goals : [];
    $("#prios").innerHTML = prios.map((g) => `<li><span>${esc(g.text)}</span></li>`).join("");
    if (!matchMedia("(max-width: 760px)").matches && ui.sel !== null) select(ui.sel);
    poll();
  }
  start();
})();
