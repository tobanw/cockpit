"use strict";

// The Sessions tab (VIEW-3) and the status lights (VIEW-2) at the page's top.
//
// Cockpit holds the user's work in one place (VIEW-18): Blocked and waiting, Next up, the queue with what is
// out of the user's hands, then one list of all the work and its sessions, which is the board, with Priorities
// beside it and Patterns, Your time and Permissions in a band under it. The Sessions tab, #sessions and
// the older #board scroll down to the list, and the tab reads as the current one while the list fills the view.
// Feedback 332 (27 Oct): "Board should be removed as it's own tab instead clicking it should just scroll down to
// the sections"; on its first build: "we already had a list of items below the main card, that should probably
// just be the "board" but maybe not called board, sessions?".
//
// The status lights: one light per open item, grouped by who the work waits for (the user, another person,
// a bot, a merge to the next stage), the agents working on it, or no one, in that group's colour. An item
// whose agent stopped, or that no one holds, is dim, and so is an item of the user's whose step waits for a
// place in the queue: the lit pilot lamps are the items the header's amber count stands for. An agent waiting
// for a command it ran still works. A second strip under it shows the same lights by stage (VIEW-6), each in
// its holder's colour. The pointer on a group (a tap on a phone) lists its items on a plate, in parts
// by who holds them and tagged with what they ask or where they stand (VIEW-5); a click on one opens it
// in All work. A light whose item is new or moved since the user last looked at its group wears a
// ring (VIEW-7). The lights change only when the state does (UI-16, UI-23), with one exception: a light whose
// item uses Claude now pulses, faster the more it used in the last ten minutes (VIEW-11).
//
// It reads app.js's state (`ui`, `BALLS`, `sessionState`) after each redraw.

(() => {
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  // The page with the list of items at its left (VIEW-26) has no list of work: its Sessions tab goes to /classic.
  // This script runs before the body exists, so it asks when it needs to know.
  const sidebar = () => document.body.dataset.layout === "sidebar";

  // The tab that reads as current: Sessions once the list's top is in the upper half of the view.
  function markTabs() {
    const list = document.getElementById("work");
    const top = list && list.getClientRects().length ? list.getBoundingClientRect().top : Infinity;
    // A short page cannot scroll the list up to the header; at the page's end with the list in view, that is Sessions.
    const atEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    const view = !sidebar() && (top < window.innerHeight / 2 || (atEnd && top < window.innerHeight)) ? "sessions" : "cockpit";
    for (const tab of document.querySelectorAll(".page-tabs a[data-view]")) {
      if (tab.dataset.view === view) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
  }

  // Scrolls down to the list. On a load with #sessions the list fills only once app.js drew the state, so the
  // scroll waits for its first redraw.
  function showList(smooth) {
    const list = document.getElementById("work");
    if (!list) return;
    if (!list.childElementCount) {
      document.addEventListener("cockpit:redraw", () => showList(false), { once: true });
      return;
    }
    list.scrollIntoView({ behavior: smooth && !still() ? "smooth" : "auto", block: "start" });
    // Focus moves with the view, so Tab goes on into the list rather than along the header's tabs.
    list.focus({ preventScroll: true });
  }
  const LIST_HASHES = new Set(["#sessions", "#board"]);

  // The status lights.

  const LIT = { you: true, people: true, bots: true, merge: true, agents: false, nobody: false };
  // Where work stands (VIEW-6), in plain words: work with no PR is research, a PR's work goes from building to
  // review, dev, staging and prod, and Cockpit's own work, which goes live without dev or staging, has a
  // group of its own. `word` tags an entry with its stage on the plates of the people and the bots.
  const STAGES = [
    { id: "research", label: "Research and questions", mark: "Research", word: "research", hint: "No PR: a question, an analysis or a plan" },
    { id: "building", label: "Building", mark: "Build", word: "building", hint: "Code in progress, its PR not yet in review" },
    { id: "review", label: "In review", mark: "Review", word: "in review", hint: "The PR is open: reviewers read it, or an agent answers them" },
    { id: "dev", label: "On dev", mark: "Dev", word: "on dev", hint: "Merged and on dev" },
    { id: "staging", label: "On staging", mark: "Staging", word: "on staging", hint: "On staging, waiting for the prod release" },
    { id: "prod", label: "In prod", mark: "Prod", word: "in prod", hint: "Shipped; something on it is still open" },
    { id: "done", label: "Done", mark: "Done", word: "done", hint: "Finished; something on it is still open" },
    { id: "cockpit", label: "Cockpit", mark: "Cockpit", word: "Cockpit", hint: "Changes to Cockpit itself, live as soon as they are built" },
  ];
  // A Cockpit item's tag on its stage's plate: where its work is.
  const COCKPIT_WORDS = {
    planning: "planning", building: "building", review: "in review", dev: "live", staging: "live", prod: "live", done: "done",
  };
  const STAGE_AT = new Map(STAGES.map((stage) => [stage.id, stage]));
  // How a plate entry names the group an item moved from.
  const WAS = {
    you: "waiting for you", people: "waiting for another person", bots: "waiting for a bot",
    merge: "waiting for a merge", agents: "with agents", nobody: "with no one",
  };
  let drawnPrint = "";

  // The sessions that work on the item: its own, and those its open steps name or went to (VIEW-2).
  const workersOf = (item) => [...new Set([...item.sessions, ...item.step_sessions])];

  // Whether one of the item's sessions works: uses Claude now, or waits for a command or a subagent it
  // started. A session at a dialog in its terminal waits for the user, and a session that only waits for a
  // scheduled prompt rests; neither counts.
  function busy(item, sessions) {
    return workersOf(item).some((id) => {
      const session = sessions.get(id);
      if (!session || session.waits_on_dialog) return false;
      // A stopped session's job file can still list work in flight; it counts only while the session runs.
      return session.working_now || (session.alive && session.in_flight.some((kind) => BACKGROUND_WORK.has(kind)));
    });
  }
  // The background work a session waits for (its job file's in-flight kinds): a command or a subagent.
  const BACKGROUND_WORK = new Set(["local_bash", "local_agent"]);

  // How fast the item's lamp pulses while one of its sessions uses Claude now (VIEW-11): 0 when none does,
  // else 1 to 3 by what its sessions' calls cost in the last ten minutes, so expensive models and long
  // contexts count for more than a quick, cheap call.
  function pulseOf(item, sessions) {
    let using = false;
    let recent = 0;
    for (const id of workersOf(item)) {
      const session = sessions.get(id);
      if (!session) continue;
      using = using || sessionState(session) === "working";
      recent += session.spend ? session.spend.recent_usd || 0 : 0;
    }
    if (!using) return 0;
    return recent >= PULSE_FAST_USD ? 3 : recent >= PULSE_MEDIUM_USD ? 2 : 1;
  }

  // How much Claude use the item's sessions took so far, in percent of one account's week (VIEW-11), and
  // the lamp size that shows it: 1 below 5 %, 2 (a tall lamp) below 20 %, 3 (a big one) from 20 %.
  function useOf(item, sessions) {
    return item.sessions.reduce((sum, id) => {
      const session = sessions.get(id);
      return sum + (session && session.spend ? session.spend.week_percent : 0);
    }, 0);
  }

  const sizeOf = (use) => (use >= 20 ? 3 : use >= 5 ? 2 : 1);
  // List-price dollars of Claude use in a session's last ten minutes from which its lamp pulses faster.
  const PULSE_MEDIUM_USD = 2;
  const PULSE_FAST_USD = 4;

  // A `gh:` key names a PR or a GitHub issue; it counts as a PR unless a link shows it is an issue.
  const PULL_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;
  const ISSUE_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/;
  const hasPull = (item) => Boolean(item.pull) || item.links.some((link) => PULL_URL.test(link.url))
    || (item.key.startsWith("gh:") && !item.links.some((link) => ISSUE_URL.test(link.url)));

  function stageOf(item) {
    if (item.project === "cockpit") return "cockpit";
    const early = !item.stage || ["planning", "building", "review"].includes(item.stage);
    if (early && !hasPull(item)) return "research";
    if (!item.stage || item.stage === "planning") return "building";
    return item.stage;
  }

  // What the user's step on an item asks (VIEW-5): a result to read is "read"; any other ask on a PR the user
  // opened is "your PR", on someone else's PR "review"; on an item with no PR GitHub has answered for, the
  // step's need says.
  function askTag(item, step) {
    if (step && step.need.startsWith("read:")) return "read";
    if (item.pull) return item.pull.mine ? "your PR" : "review";
    const kind = step ? step.need.split(/[:@-]/)[0] : "";
    if (kind === "review" || kind === "approve") return "review";
    if (kind === "decide" || kind === "question") return "decide";
    if (kind === "reply" || kind === "answer") return "reply";
    return "other";
  }

  const named = (item, kind) => item.waiting_on.filter((entry) => entry.kind === kind).map((entry) => entry.who).join(", ");

  // Who holds an item inside its group, which heads its part of the group's plate: the user's queue or
  // ready next, the people or bots it waits on, or the release it waits for (else the stage it waits to
  // leave). The agents' and no one's plates list their items in one part.
  function holderOf(item, queued) {
    if (item.ball === "you") return queued.has(item.id) ? "In your queue" : "Ready next";
    if (item.ball === "people") return named(item, "person");
    if (item.ball === "bots") return named(item, "bot");
    if (item.ball === "merge") return named(item, "release") || (STAGE_AT.get(item.stage) || { label: "" }).label;
    return "";
  }

  // The item's PR as its repo and number: GitHub's answer, else its key.
  function prLabel(item) {
    if (item.pull) return item.pull.ref.split("/").pop();
    return item.key.startsWith("gh:") ? item.key.split("/").pop() : "";
  }

  // An entry's tag on its group's plate: on the user's, what the step asks; with people or bots, the
  // stage; waiting for a merge, the PR.
  function tagOf(item, step) {
    if (item.ball === "you") return askTag(item, step);
    if (item.ball === "people" || item.ball === "bots") return STAGE_AT.get(stageOf(item)).word;
    if (item.ball === "merge") return prLabel(item);
    return "";
  }

  // An entry's tag on its stage's plate: on Cockpit's, where its work is; elsewhere who holds it, where its
  // lamp's colour does not say.
  function whoOf(item) {
    if (stageOf(item) === "cockpit") return COCKPIT_WORDS[item.stage] || "";
    if (item.ball === "people") return named(item, "person");
    if (item.ball === "bots") return named(item, "bot");
    if (item.ball === "merge") return named(item, "release");
    return "";
  }

  // What changed since the user last looked (VIEW-7). This browser keeps, for each open item, the group and
  // the stage it was in when the user last looked at that group's or that stage's plate
  // (`cockpit-overview-seen` in localStorage). An item that is new or moved since has its lamp ringed,
  // and its plate entry says where it was. A plate that stayed open SEEN_AFTER_MS marks its entries seen
  // when it closes. A browser with nothing kept, or without storage, starts from what the page shows.
  // Renamed when the groups changed (2026-10-16), so no lamp is ringed for a group that no longer exists.
  const SEEN_KEY = "cockpit-overview-seen-2";
  const SEEN_AFTER_MS = 800;
  let seen = null;
  let looking = null;

  function readSeen() {
    try {
      const value = JSON.parse(localStorage.getItem(SEEN_KEY) || "null");
      if (value && value.balls && value.stages) return value;
    } catch {
      // Storage blocked: the page starts from what it shows.
    }
    return null;
  }

  // Keeps the record of open items only, so a closed item leaves it.
  function keepSeen(entries) {
    const open = new Set(entries.map((entry) => String(entry.id)));
    for (const record of [seen.balls, seen.stages]) {
      for (const id of Object.keys(record)) if (!open.has(id)) delete record[id];
    }
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    } catch {
      // As above: the record lasts as long as the page.
    }
  }

  // Where an item was when the user last looked: "new", "was <where>", or "" when it has not moved.
  function movedFrom(record, id, now, words) {
    if (!(id in record)) return "new";
    return record[id] === now ? "" : `was ${words(record[id])}`;
  }

  // Marks a plate's entries seen: their group or stage as it is now, and a new item in both.
  function markSeen(strip, entries, all) {
    for (const entry of entries) {
      if (strip === "ball" || !(entry.id in seen.balls)) seen.balls[entry.id] = entry.ball;
      if (strip === "stage" || !(entry.id in seen.stages)) seen.stages[entry.id] = entry.stage;
    }
    keepSeen(all);
    drawnPrint = "";
    drawLights();
  }

  // A plate counts as read once it stayed open SEEN_AFTER_MS: from the pointer coming onto its group to
  // the pointer leaving, or from the focus coming in to the focus leaving (a tap on a phone, where the
  // touch's own pointer events end at once and are left out).
  function watchLooks(cell, id, onSeen) {
    const start = () => {
      if (!looking || looking.id !== id) looking = { id, at: Date.now() };
    };
    const end = () => {
      if (!looking || looking.id !== id) return;
      const read = Date.now() - looking.at >= SEEN_AFTER_MS;
      looking = null;
      if (read) onSeen();
    };
    cell.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") start(); });
    cell.addEventListener("pointerleave", (event) => { if (event.pointerType !== "touch") end(); });
    cell.addEventListener("focusin", start);
    cell.addEventListener("focusout", (event) => { if (!cell.contains(event.relatedTarget)) end(); });
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // What a dim lamp means in a group: the user's step not yet in the queue, or an agent not working.
  const dimWords = (ball) => (ball === "you" ? "ready next" : "idle");

  // The plate's detail line: how many of the user's items have a step in the queue, how many of the
  // agents' items have their agent working and how many are idle (both always), or that no one holds
  // the items; the other groups need none. A stage's plate says what the stage holds.
  function groupDetail(group) {
    if (group.stage) return group.stage.hint;
    const dim = group.entries.filter((entry) => !entry.lit).length;
    const lit = group.entries.length - dim;
    if (group.ball === "nobody") return "No one holds these";
    if (group.ball === "agents") {
      const stalled = group.entries.filter((entry) => entry.stalledAt).length;
      return `${lit} working · ${dim} idle${stalled ? ` · ${stalled} stalled` : ""}`;
    }
    if (dim === 0) return "";
    return lit ? `${lit} in your queue · ${dim} ${dimWords(group.ball)}` : `${dim} ${dimWords(group.ball)}`;
  }

  // The plate's readout: the agents' group counts only the items whose agent works now, the others
  // every item.
  function groupCount(group) {
    return group.ball === "agents" ? group.entries.filter((entry) => entry.lit).length : group.entries.length;
  }

  // The groups' parts: one per holder, the user's queue above ready next and the others with the most first;
  // a group without holders is one part.
  function partsOf(group) {
    const parts = new Map();
    for (const entry of group.entries) {
      const name = group.stage ? "" : entry.holder;
      if (!parts.has(name)) parts.set(name, []);
      parts.get(name).push(entry);
    }
    const list = [...parts];
    if (group.ball === "you") list.sort(([one], [other]) => (one === "Ready next") - (other === "Ready next"));
    else list.sort((one, other) => other[1].length - one[1].length);
    return list;
  }

  // A lamp's size says how much Claude use its item took so far; it pulses while one of the item's
  // sessions uses Claude now (VIEW-11).
  const lampSize = (entry) => `${entry.size > 1 ? ` size-${entry.size}` : ""}${entry.pulse ? ` pulse-${entry.pulse}` : ""}`;

  function entryButton(entry, group) {
    const moved = group.stage ? entry.movedStage : entry.movedBall;
    const tag = group.stage ? entry.who : entry.tag;
    const button = el("button", `light-item${entry.lit ? "" : " dim"}${moved ? " moved" : ""}${entry.stalled ? " stalled" : ""}`);
    button.type = "button";
    const use = [entry.pulse ? "using Claude now" : entry.working && "waiting for a command it ran", entry.use && `used ${entry.use}`]
      .filter(Boolean).join(", ");
    const stalled = entry.stalledAt ? `stalled ${age(entry.stalledAt)}` : "";
    button.setAttribute("aria-label", `${entry.title}${stalled ? `, ${stalled}` : ""}${moved ? `, ${moved}` : ""}${use ? `, ${use}` : ""}: open it`);
    if (use) button.title = `Claude: ${use}`;
    const when = el("span", "light-age", entry.age);
    if (entry.at) when.dataset.time = entry.at;
    button.append(el("span", `lamp ball-${entry.ball}${entry.stalled ? " stalled" : ""}${lampSize(entry)}`), el("span", "light-title", entry.title));
    // A stage plate leaves the Cockpit tag out: Cockpit work is its own group there (VIEW-6).
    const cockpit = !group.stage && Icons.cockpitTag(entry.project);
    if (cockpit) button.append(cockpit);
    if (stalled) button.append(el("span", `light-stalled${entry.stalled ? " raised" : ""}`, stalled));
    if (moved) button.append(el("span", "light-moved", moved));
    if (tag) button.append(el("span", "entry-tag", tag));
    button.append(when);
    button.addEventListener("click", () => openInWork(entry.id, entry.ball));
    return button;
  }

  // A plate drops under each group: the group's character (a stage has none), name, a short detail
  // where one helps and its count as its header, then each item's title, tags and how long since it
  // changed, in parts by who holds them.
  function plate(group) {
    const list = el("div", "light-list");
    const head = el("div", "light-head");
    const naming = el("span", "light-naming");
    naming.append(el("span", "light-name", group.label));
    const detail = groupDetail(group);
    if (detail) naming.append(el("span", "light-detail", detail));
    if (!group.stage) head.append(el("span", "light-head-mark"));
    head.append(naming, el("b", "light-count", String(groupCount(group))));
    list.append(head);
    for (const [name, entries] of partsOf(group)) {
      const part = el("div", "holder");
      if (name) {
        const top = el("div", "holder-head");
        top.append(el("span", "holder-name", name), el("b", "holder-count", String(entries.length)));
        part.append(top);
      }
      for (const entry of entries) part.append(entryButton(entry, group));
      list.append(part);
    }
    return list;
  }

  // VIEW-12: the (i) at the end of the top strip, with a short legend of the lights. Like a group, it
  // opens on hover, on focus and on a tap, and its card is placed by placeLists.
  const LEGEND_COLOURS = [
    ["you", "You"],
    ["agents", "An agent works on it"],
    ["merge", "A merge to the next stage"],
    ["people", "Another person, a bot, or no one"],
  ];

  function legendRow(lamp, words) {
    const row = el("div", "legend-row");
    row.append(el("span", `lamp ${lamp}`), el("span", "", words));
    return row;
  }

  function legendPart(title, rows) {
    const part = el("div", "holder");
    part.append(el("div", "holder-head", title), ...rows);
    return part;
  }

  function legend() {
    const key = el("span", "lights-key");
    const info = el("span", "lights-info");
    info.tabIndex = 0;
    info.setAttribute("role", "button");
    info.setAttribute("aria-label", "What the lights mean");
    info.setAttribute("aria-describedby", "lights-legend");
    info.append(Icons.icon("info"));
    const card = el("div", "light-list lights-legend");
    card.id = "lights-legend";
    card.append(
      legendPart("Each light is an open item, coloured by who it waits for",
        LEGEND_COLOURS.map(([ball, words]) => legendRow(`ball-${ball}`, words))),
      legendPart("Its look", [
        legendRow("ball-agents dim", "Dim: its agent stopped, no one has it, or your step waits for a place in the queue"),
        legendRow("ball-agents stalled", "Red: urgent or high work none of whose sessions has worked for 30 minutes"),
        legendRow("ball-you moved", "Ringed: new or moved since you last looked at its group"),
        legendRow("ball-agents pulse-2", "Pulsing: it uses Claude now, faster the more it used in the last 10 minutes"),
      ]),
      legendPart("Its size: the Claude use of its sessions so far", [
        legendRow("ball-agents", "Under 5 % of a week"),
        legendRow("ball-agents size-2", "5 to 20 %"),
        legendRow("ball-agents size-3", "20 % or more"),
      ]),
      el("p", "legend-foot", "The top row groups the items by who the work waits for, the row under it by stage. Point at a group to see its items."));
    key.append(info, card);
    return key;
  }

  function drawStrip(groups, kind, all, sum) {
    const panel = el("div", `lights ${kind === "stage" ? "stages" : "holders"}`);
    for (const group of groups) {
      const moved = group.entries.filter((entry) => (group.stage ? entry.movedStage : entry.movedBall)).length;
      const cell = el("div", `light-group ${group.stage ? `stage-group stage-${group.stage.id}` : group.ball}`);
      cell.dataset.group = group.id;
      cell.tabIndex = 0;
      cell.setAttribute("role", "group");
      cell.setAttribute("aria-label", `${group.words}${moved ? `, ${moved} new or moved since you looked` : ""}`);
      const lamps = el("span", "lamps");
      lamps.setAttribute("aria-hidden", "true");
      for (const entry of group.entries) {
        const ring = group.stage ? entry.movedStage : entry.movedBall;
        const lamp = el("span", `lamp ball-${entry.ball}${entry.lit ? "" : " dim"}${entry.stalled ? " stalled" : ""}${ring ? " moved" : ""}${lampSize(entry)}`);
        // Task done finds the item's lamp to send it off the strip (CONTROL-15).
        lamp.dataset.item = entry.id;
        lamps.append(lamp);
      }
      cell.append(group.stage ? el("span", "stage-mark", group.stage.mark) : el("span", "light-mark"), lamps, plate(group));
      watchLooks(cell, group.id, () => markSeen(kind, group.entries, all));
      panel.append(cell);
    }
    panel.append(sum);
    return panel;
  }

  function drawLights() {
    const box = document.getElementById("overview");
    const state = typeof ui === "object" && ui.state;
    if (!box || !state) return;
    const sessions = new Map(state.sessions.map((session) => [session.session_id, session]));
    const queued = new Set(state.queue.map((step) => step.item_id));
    const steps = new Map();
    for (const step of [...state.queue, ...state.ready_next]) if (!steps.has(step.item_id)) steps.set(step.item_id, step);
    const order = BALLS.map(([ball]) => ball).filter((ball) => ball !== "done");
    // An item the user just completed or closed has left already, while the server confirms (CONTROL-15).
    const open = state.items.filter((item) => order.includes(item.ball) && !ui.finishing.has(item.id));
    if (seen === null) {
      seen = readSeen();
      if (seen === null) {
        seen = { balls: {}, stages: {} };
        for (const item of open) {
          seen.balls[item.id] = item.ball;
          seen.stages[item.id] = stageOf(item);
        }
        keepSeen(open);
      }
    }
    const entries = open.map((item) => {
      const stage = stageOf(item);
      const working = busy(item, sessions);
      const pulse = working ? pulseOf(item, sessions) : 0;
      const use = useOf(item, sessions);
      return {
        id: item.id,
        title: item.title,
        ball: item.ball,
        stage,
        lit: item.ball === "you" ? queued.has(item.id) : LIT[item.ball] || (item.ball !== "nobody" && working),
        // Urgent or high work whose agents stopped half an hour ago or more (SPEC SWEEP-20): a red lamp.
        // Every stalled item says so; urgent and high ones also turn their lamp red.
        stalled: Boolean(item.stalled_since) && ["urgent", "high"].includes(item.priority),
        stalledAt: item.stalled_since,
        working,
        pulse,
        size: sizeOf(use),
        use: use >= 1 ? `${Math.round(use)}% of a week` : use > 0 ? "under 1% of a week" : "",
        age: item.updated_at ? age(item.updated_at) : "",
        at: item.updated_at,
        holder: holderOf(item, queued),
        tag: tagOf(item, steps.get(item.id)),
        project: item.project,
        who: whoOf(item),
        movedBall: movedFrom(seen.balls, item.id, item.ball, (ball) => WAS[ball] || ball),
        movedStage: movedFrom(seen.stages, item.id, stage, (was) => (STAGE_AT.has(was) ? STAGE_AT.get(was).word : was)),
      };
    });
    // Lit lamps first, so a group's lit count reads at a glance; each part keeps the newest first. On a
    // stage the lamps stand by who holds them, in the status lights' order.
    const byLit = (one, other) => other.lit - one.lit;
    const holders = BALLS.filter(([ball]) => ball !== "done").map(([ball, label]) => {
      const mine = entries.filter((entry) => entry.ball === ball).sort(byLit);
      const dim = mine.filter((entry) => !entry.lit).length;
      const words = ball === "agents"
        ? `${label}: ${mine.length - dim} working, ${dim} idle`
        : `${label}: ${mine.length}${dim && ball !== "nobody" ? `, ${dim} ${dimWords(ball)}` : ""}`;
      return { id: `ball:${ball}`, ball, label, words, entries: mine };
    }).filter((group) => group.entries.length > 0);
    const stages = STAGES.map((stage) => {
      const mine = entries.filter((entry) => entry.stage === stage.id)
        .sort((one, other) => order.indexOf(one.ball) - order.indexOf(other.ball) || byLit(one, other));
      return { id: `stage:${stage.id}`, stage, label: stage.label, words: `${stage.label}: ${mine.length}`, entries: mine };
    }).filter((group) => group.entries.length > 0);
    const print = JSON.stringify([holders, stages]);
    if (print === drawnPrint && box.firstChild) return;
    drawnPrint = print;
    const total = entries.length;
    const sum = el("span", "lights-sum", total ? `${total} open` : "Nothing open");
    sum.title = `${total} open items, one light each`;
    const stageSum = el("span", "lights-sum", "by stage");
    stageSum.title = "The same items by where the work stands, each light in the colour of who has the next move";
    const strips = [drawStrip(holders, "ball", entries, sum)];
    if (stages.length) strips.push(drawStrip(stages, "stage", entries, stageSum));
    strips[0].append(legend());
    // A redraw keeps the focus where it was: on a group, or on an item in its plate.
    const focused = box.contains(document.activeElement) ? document.activeElement : null;
    const groupId = focused && focused.closest(".light-group") ? focused.closest(".light-group").dataset.group : null;
    const itemAt = focused && focused.matches(".light-item") ? [...focused.closest(".light-list").querySelectorAll(".light-item")].indexOf(focused) : -1;
    box.replaceChildren(...strips);
    layOut();
    if (groupId) {
      const cell = box.querySelector(`.light-group[data-group="${groupId}"]`);
      const items = cell ? cell.querySelectorAll(".light-item") : [];
      const target = itemAt >= 0 && items.length ? items[Math.min(itemAt, items.length - 1)] : cell;
      if (target) target.focus();
    }
  }

  // A strip wider than the screen first shows its lamps at one size, then drops its sum and narrows its
  // groups, then packs its lamps closer, so every group stays in view. The plates are left out of the measure: placeLists moves them.
  function fitStrips() {
    for (const strip of document.querySelectorAll("#overview .lights")) {
      strip.classList.remove("one-size", "tight", "packed");
      for (const step of ["one-size", "tight", "packed"]) {
        const right = strip.getBoundingClientRect().right;
        if ([...strip.children].every((part) => part.getBoundingClientRect().right <= right + 0.5)) break;
        strip.classList.add(step);
      }
    }
  }

  function layOut() {
    fitStrips();
    placeLists();
  }

  // Each group's plate drops from the group's left edge, moved left as far as it needs to end inside
  // its strip, so no plate reaches past the screen's edge, shown or hidden. All reads come before any
  // write, so the page is laid out once, not once per plate.
  function placeLists() {
    const lists = [...document.querySelectorAll("#overview .light-list")];
    for (const list of lists) list.style.removeProperty("left");
    const shifts = lists.map((list) => {
      const bounds = list.closest(".lights").getBoundingClientRect();
      const left = list.parentElement.getBoundingClientRect().left;
      const over = left + list.offsetWidth - bounds.right;
      return over > 0 ? Math.round(Math.min(over, left - bounds.left)) : 0;
    });
    lists.forEach((list, at) => {
      if (shifts[at]) list.style.left = `${-shifts[at]}px`;
    });
  }

  // Opens an item's row in All work: its group opens (Matters most, or the one for who has the next move), then
  // its row, which comes to the middle of the screen.
  // Returns what it showed, or null.
  async function openInWork(itemId, ball) {
    // An item search's filter hides shows again (app.js, VIEW-21).
    window.revealItem?.(itemId);
    // Work that waits for the user has no row; app.js opens its step instead (VIEW-18).
    if (!document.querySelector(`#work .row[data-item="${itemId}"]`)) {
      const step = window.openItemStep(itemId);
      if (step) return step;
    }
    const listed = document.querySelector(`#work .row[data-item="${itemId}"]`);
    const group = listed ? listed.closest("details.group") : document.querySelector(`#work details.group.${ball}`);
    if (group && !group.open) {
      group.open = true;
      // app.js records the open group on its toggle event, which fires after this task.
      await new Promise((resolve) => setTimeout(resolve));
    }
    const row = document.querySelector(`#work .row[data-item="${itemId}"]`);
    if (row && !row.classList.contains("open")) row.querySelector(".row-head").click();
    const shown = document.querySelector(`#work .row[data-item="${itemId}"]`);
    if (shown) shown.scrollIntoView({ block: "center" });
    return shown;
  }
  // app.js's Pinned list opens its items here too.
  window.openInWork = openInWork;

  function start() {
    for (const tab of document.querySelectorAll(".page-tabs a[data-view]")) {
      tab.addEventListener("click", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Each page keeps its own tab in place: / its Cockpit tab, /classic its Sessions tab. The other tab is a
        // link to the other page.
        if (tab.dataset.view !== (sidebar() ? "cockpit" : "sessions")) return;
        event.preventDefault();
        if (tab.dataset.view === "sessions") {
          if (location.hash !== "#sessions") history.pushState(null, "", "#sessions");
          showList(true);
        } else {
          if (location.hash) history.pushState(null, "", `${location.pathname}${location.search}`);
          window.scrollTo({ top: 0, behavior: still() ? "auto" : "smooth" });
        }
      });
    }
    // The page with the list of items at its left sends a link to the list of work on to /classic, which has it.
    const toList = (smooth) => {
      if (!LIST_HASHES.has(location.hash)) return;
      if (sidebar()) location.replace(`/classic${location.hash}`);
      else showList(smooth);
    };
    toList(false);
    window.addEventListener("hashchange", () => toList(true));
    let marking = false;
    window.addEventListener("scroll", () => {
      if (marking) return;
      marking = true;
      requestAnimationFrame(() => { marking = false; markTabs(); });
    }, { passive: true });
    document.addEventListener("cockpit:redraw", markTabs);
    markTabs();

    // The lights follow each of app.js's redraws.
    if (document.getElementById("overview")) {
      document.addEventListener("cockpit:redraw", drawLights);
      drawLights();
      window.addEventListener("resize", layOut);
      document.fonts.ready.then(layOut);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
