"use strict";

// The Settings page (SPEC CONTROL-35). In view: this browser's look, send key and Vim editing, kept in the browser
// (prefs.js), so they apply at once, then Cockpit's time zone and the way to its priorities. Collapsed until opened:
// the model defaults, and the briefing's team and, with the schedule on in the setup, the hour the morning briefing
// comes and, with the weekly digest on, the digest's day and hour or no digest (briefing.schedule). Each schedule
// change sends the whole schedule. One save is in flight at a time; a change made meanwhile goes out once it returns,
// so the page ends on what Cockpit holds after the last save.

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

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

async function api(method, path, body) {
  const options = {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  };
  // A read waits through a restart of Cockpit; an action is sent again until Cockpit has it (CODE-5).
  const { response, data } = method === "GET" ? await readThroughRestart(path, options) : await sendAction(path, options, TRY_MS, null);
  if (response.status === 401) {
    location.href = "/auth/google";
    throw Object.assign(new Error("Signed out"), { status: 401 });
  }
  if (!response.ok) throw Object.assign(new Error(data.detail || `Cockpit answered ${response.status}`), { status: response.status });
  return data;
}

function hourPick(label) {
  return h("select", { class: "field settings-pick", "aria-label": label },
    Array.from({ length: 24 }, (_, hour) => h("option", { value: hour, text: `${String(hour).padStart(2, "0")}:00` })));
}

// A setting: what it does at the left, its controls at the right.
function row(title, about, ...controls) {
  return h("div", { class: "settings-row" },
    h("div", { class: "settings-what" }, h("h3", { text: title }), h("p", { class: "note" }, about)),
    h("div", { class: "settings-controls" }, ...controls));
}

// A section that is collapsed until opened: its heading, with a line on what it holds.
function fold(title, about, ...children) {
  return h("details", { class: "more settings-fold" },
    h("summary", {}, h("h2", { class: "settings-part", text: title }), h("span", { class: "note", text: about })),
    ...children.filter(Boolean));
}

function pick(label, choices, value, onchange) {
  const select = h("select", { class: "field settings-pick", "aria-label": label },
    choices.map(([key, text]) => h("option", { value: key, text })));
  select.value = value;
  select.addEventListener("change", () => onchange(select.value));
  return select;
}

// This browser's settings: each applies as it is picked, here and in Cockpit's other open pages.
function browserRows() {
  const prefs = window.CockpitPrefs;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const mod = mac ? "⌘" : "Ctrl";
  const theme = pick("Theme", [["system", "System"], ["light", "Light"], ["dark", "Dark"]], prefs.theme(),
    (value) => prefs.setTheme(value));
  const send = pick("Send key", [["mod-enter", `${mod}+Enter`], ["enter", "Enter"]], prefs.sendKey(),
    (value) => prefs.setSendKey(value));
  const vim = pick("Vim editing", [["off", "Off"], ["on", "On"]], prefs.vim() ? "on" : "off",
    (value) => prefs.setVim(value === "on"));
  // Another tab may change them meanwhile.
  window.addEventListener("storage", () => {
    theme.value = prefs.theme();
    send.value = prefs.sendKey();
    vim.value = prefs.vim() ? "on" : "off";
  });
  return [
    h("h2", { class: "settings-part", text: "This browser" }),
    row("Theme", "System follows your device's light or dark look.", theme),
    row("Send key", `What sends a reply, a message or a new item. With Enter, Shift+Enter starts a new line and ${mod}+Enter still sends; on a phone Enter always starts a new line.`, send),
    row("Vim editing", "Vim keys in reply boxes.", vim),
  ];
}

// Cockpit's time zone, which its times, briefing and schedules run on (CONTROL-32).
function zoneRow(data, changed) {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const names = [...new Set([...(Intl.supportedValuesOf?.("timeZone") ?? []), data.zone, device])].sort();
  const clock = (name) => new Date().toLocaleTimeString([], { timeZone: name, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const said = h("p", { class: "note settings-said zone-said", role: "status" });
  let held = data.zone;
  // "Use this device's zone" picks the browser's own zone in one press while it differs.
  const own = h("button", { class: "button small ghost", type: "button" });
  const showOwn = () => {
    own.hidden = device === held || device.startsWith("Etc/") || device === "UTC";
    own.textContent = `Use this device's zone: ${device.split("/").pop().replaceAll("_", " ")}`;
  };
  const zone = pick("Time zone", names.map((name) => [name, `${name.replaceAll("_", " ")} · ${clock(name)}`]), data.zone, async (value) => {
    said.textContent = "Saving…";
    said.classList.remove("fail");
    try {
      held = (await api("PUT", "/api/timezone", { zone: value })).zone;
      said.textContent = "Saved";
      changed(held);
    } catch (error) {
      logError("saving the time zone", error);
      said.textContent = `Not saved: ${error.message}`;
      said.classList.add("fail");
    }
    zone.value = held;
    showOwn();
  });
  own.addEventListener("click", () => {
    zone.value = device;
    zone.dispatchEvent(new Event("change"));
  });
  zone.classList.add("settings-zone-pick");
  showOwn();
  return [row("Time zone", "Cockpit uses it for your morning briefing, scheduled prompts, the sweeper's work hours and the days in your time report.", zone, own), said];
}

function form(data) {
  let held = data.schedule;
  let sending = false;
  let again = false;
  const briefingHour = hourPick("Morning briefing hour");
  const digestDay = h("select", { class: "field settings-pick", "aria-label": "Weekly digest day" },
    DAYS.map((name, index) => h("option", { value: index, text: name })), h("option", { value: "", text: "No digest" }));
  const digestHour = hourPick("Weekly digest hour");
  const said = h("p", { class: "note settings-said schedule-said", role: "status" });

  const show = (schedule) => {
    briefingHour.value = String(schedule.briefing_hour);
    digestDay.value = schedule.digest_day === null ? "" : String(schedule.digest_day);
    digestHour.value = String(schedule.digest_hour);
    digestHour.disabled = schedule.digest_day === null;
  };
  // With the digest off its controls are not on the page, and the schedule keeps what Cockpit holds for it.
  const chosen = () => ({
    briefing_hour: Number(briefingHour.value),
    digest_day: data.digest ? (digestDay.value === "" ? null : Number(digestDay.value)) : held.digest_day,
    digest_hour: data.digest ? Number(digestHour.value) : held.digest_hour,
  });
  async function save() {
    if (sending) {
      again = true;
      return;
    }
    sending = true;
    said.textContent = "Saving…";
    said.classList.remove("fail");
    let failed = null;
    try {
      held = (await api("PUT", "/api/settings", chosen())).schedule;
    } catch (error) {
      logError("saving the settings", error);
      failed = error;
    }
    sending = false;
    if (again) {
      again = false;
      save();
      return;
    }
    show(held);
    said.textContent = failed ? `Not saved: ${failed.message}` : "Saved";
    said.classList.toggle("fail", failed !== null);
  }

  show(held);
  for (const pick of [briefingHour, digestDay, digestHour]) pick.addEventListener("change", save);
  digestDay.addEventListener("change", () => { digestHour.disabled = digestDay.value === ""; });

  // The digest's wait is briefing.DIGEST_WAIT_HOURS.
  const zone = h("span", { class: "settings-zone", text: data.zone.replaceAll("_", " ") });
  return [
    row("Morning briefing", h("span", {}, "The hour your briefing on the team comes each day, ", zone, " time."), briefingHour),
    data.digest && row("Weekly digest",
      "The day and hour of your catch-up on the week. It waits up to four hours for that day's briefing.",
      digestDay, digestHour),
    said,
  ];
}

function trackingRow(enabled) {
  const toggle = h("input", { type: "checkbox", role: "switch", "aria-label": "Time tracking", checked: enabled });
  const status = h("span", { class: "note", role: "status", text: enabled ? "On" : "Off" });
  toggle.addEventListener("change", async () => {
    toggle.disabled = true;
    status.textContent = "Saving…";
    try {
      const saved = await api("PUT", "/api/settings/time-tracking", { enabled: toggle.checked });
      toggle.checked = saved.enabled;
      status.textContent = saved.enabled ? "On" : "Off";
      if (window.parent !== window) window.parent.refresh?.();
    } catch (error) {
      toggle.checked = !toggle.checked;
      status.textContent = error.message;
    } finally {
      toggle.disabled = false;
    }
  });
  return row("Time tracking",
    "Automatically time open steps, active minutes and feedback across devices. Includes activity from a connected Mac. Turning this off keeps past records.",
    status, toggle);
}

// Priorities and inbox rules have their own editor on the Cockpit page: framed over it, the press opens it there.
function inboxRow() {
  const open = h("button", { class: "button small", type: "button", text: "Open" });
  open.addEventListener("click", () => {
    const framed = window.parent !== window && typeof window.parent.openSettings === "function";
    if (framed) {
      window.parent.openSettings("goals");
      window.parent.postMessage({ cockpitCenter: "close" }, location.origin);
      return;
    }
    try { sessionStorage.setItem("cockpit.showSection", "goals"); } catch { /* the page opens on its usual view */ }
    location.assign("/#home/goals");
  });
  return row("Priorities and inbox rules", "What matters most this week, and how the sweeper sorts what reaches your inbox.", open);
}

// What each kind of session starts on (model_defaults.py): Automatic, named with the model it starts now, or a
// provider, model and effort. Each change saves that kind at once; the page then shows what Cockpit holds.
const ROLES = [
  ["task", "New tasks", "A task you add, or one the sweeper starts, unless its own picks say otherwise."],
  ["sweeper", "Sweeper", "The session that sorts your inbox. It moves to the other of Claude and Codex while this one is out of quota."],
  ["review", "Reviews", "Pull request reviews. A pick here replaces the model setup.toml names for a repository."],
  ["briefing", "Briefing and digest", "The morning briefing and the weekly digest, which read GitHub, Linear and Slack."],
];

function modelChoices(options) {
  const status = h("p", { class: "note settings-said", role: "status" });
  const groups = Object.entries(options).map(([provider, offered]) => {
    const names = offered.models.map(([name]) => name);
    const boxes = offered.models.map(([value, text]) => {
      const box = h("input", { type: "checkbox", value });
      box.addEventListener("change", () => {
        const visible = new Set(boxes.filter(({ box }) => box.checked).map(({ box }) => box.value));
        try {
          CockpitPrefs.setVisibleModels(provider, names, visible);
          status.textContent = "Saved in this browser";
        } catch {
          status.textContent = "Could not save. Check browser storage permissions.";
        }
        document.dispatchEvent(new Event("cockpit:models"));
      });
      return { box, label: h("label", {}, box, text) };
    });
    const refresh = () => {
      const visible = CockpitPrefs.visibleModels(provider, names);
      for (const { box } of boxes) {
        box.checked = visible.has(box.value);
        box.disabled = box.checked && visible.size === 1;
      }
    };
    document.addEventListener("cockpit:models", refresh);
    refresh();
    return h("fieldset", { class: "model-list" }, h("legend", { text: offered.name }), boxes.map(({ label }) => label));
  });
  return fold("Models", "Choose which models appear in pickers",
    h("p", { class: "note", text: "Keep at least one model per provider. Hiding a model leaves existing sessions and saved defaults unchanged." }),
    ...groups, status);
}

function modelRows(models) {
  const choices = (provider, offered, current) => {
    const visible = CockpitPrefs.visibleModels(provider, offered.models.map(([name]) => name));
    return offered.models.filter(([name]) => visible.has(name) || name === current);
  };
  let held = models;
  const said = h("p", { class: "note settings-said models-said", role: "status" });
  // Saves go one at a time, in the order picked; the page redraws once the last one is back.
  let queue = Promise.resolve();
  let waiting = 0;
  let failed = null;
  const send = (body) => {
    waiting += 1;
    said.textContent = "Saving…";
    said.classList.remove("fail");
    queue = queue.then(async () => {
      try {
        held = await api("PUT", "/api/settings/models", body);
      } catch (error) {
        logError("saving a model default", error);
        failed = error;
      }
      waiting -= 1;
      if (waiting > 0) return;
      said.textContent = failed ? `Not saved: ${failed.message}` : "Saved";
      said.classList.toggle("fail", failed !== null);
      failed = null;
      for (const each of rows) each.show();
    });
  };
  const kind = ([role, title, about]) => {
    const provider = h("select", { class: "field settings-pick", "aria-label": `${title} provider` });
    const model = h("select", { class: "field settings-pick", "aria-label": `${title} model` });
    const effort = h("select", { class: "field settings-pick", "aria-label": `${title} effort` });
    const fill = (select, choices, value) => {
      select.replaceChildren(...choices.map(([key, text]) => h("option", { value: key, text })));
      select.value = value;
    };
    const show = () => {
      const pick = held.picks[role];
      // A schedule removed since the page loaded has nothing left to offer.
      const automatic = held.automatic[role] ? `Automatic · ${held.automatic[role]}` : "Automatic";
      const offers = (held.providers[role] || []).map((name) => [name, held.options[name].name]);
      fill(provider, [["", automatic], ...offers], pick ? pick.provider : "");
      const offered = pick && held.options[pick.provider];
      model.hidden = effort.hidden = !offered;
      if (!offered) return;
      fill(model, choices(pick.provider, offered, pick.model), pick.model);
      effort.hidden = !offered.efforts.length;
      fill(effort, offered.efforts.map((name) => [name, name === offered.effort ? `${name} (default)` : name]), pick.effort || "");
    };
    const save = (body) => send({ role, ...body });
    // A new provider starts on its first model at its default effort.
    provider.addEventListener("change", () => {
      const offered = held.options[provider.value];
      save(offered ? { provider: provider.value, model: choices(provider.value, offered)[0][0], effort: offered.effort } : { provider: null, model: null, effort: null });
    });
    const current = () => ({ provider: provider.value, model: model.value, effort: effort.hidden ? null : effort.value });
    model.addEventListener("change", () => save(current()));
    effort.addEventListener("change", () => save(current()));
    show();
    return { show, el: row(title, about, provider, model, effort) };
  };
  const kinds = ROLES.map(kind);
  const scheduled = models.schedules.map((each) => kind([`schedule:${each.name}`, each.title,
    `The scheduled prompt ${each.name}. Automatic is the model set on the schedule, else your New tasks pick.`]));
  const rows = [...kinds, ...scheduled];
  document.addEventListener("cockpit:models", () => { if (!waiting) rows.forEach((each) => each.show()); });
  return fold("Model defaults", "What each kind of session starts on", ...kinds.map((each) => each.el),
    scheduled.length > 0 && h("h2", { class: "settings-part", text: "Scheduled prompts" }),
    ...scheduled.map((each) => each.el), said);
}

// The people the briefing follows, in the user's words (briefing.team). Saved with Save; empty means no briefing.
function teamRow(data) {
  const field = h("textarea", { class: "field settings-team", rows: 4, maxlength: data.team_limit, "aria-label": "Briefing team",
    placeholder: "Who the briefing follows, and what each works on" });
  field.value = data.team || "";
  let held = field.value;
  const save = h("button", { class: "button small primary", type: "button", text: "Save", disabled: true });
  const said = h("p", { class: "note settings-said team-said", role: "status" });
  field.addEventListener("input", () => { save.disabled = field.value === held; });
  save.addEventListener("click", async () => {
    said.textContent = "Saving…";
    said.classList.remove("fail");
    try {
      held = (await api("PUT", "/api/team", { team: field.value })).team;
      field.value = held;
      said.textContent = held ? "Saved" : "Saved: no briefing until you name someone";
    } catch (error) {
      logError("saving the briefing team", error);
      said.textContent = `Not saved: ${error.message}`;
      said.classList.add("fail");
    }
    save.disabled = field.value === held;
  });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !save.disabled) { event.preventDefault(); save.click(); }
  });
  const wide = h("div", { class: "settings-row settings-wide" },
    h("div", { class: "settings-what" }, h("h3", { text: "Team" }),
      h("p", { class: "note", text: "The people your morning briefing follows, one per line with what they work on. Empty means no briefing." })),
    field, h("div", { class: "settings-controls" }, save));
  return [wide, said];
}

async function load() {
  const holder = document.getElementById("settings");
  try {
    const data = await api("GET", "/api/settings");
    Loading.settle(holder);
    const schedule = data.schedule ? form(data) : [];
    const shown = (zone) => holder.querySelectorAll(".settings-zone").forEach((span) => { span.textContent = zone.replaceAll("_", " "); });
    holder.replaceChildren(...[
      ...browserRows(),
      modelChoices(data.models.options),
      h("h2", { class: "settings-part", text: "Cockpit" }),
      ...zoneRow(data, shown),
      trackingRow(data.time_tracking),
      inboxRow(),
      modelRows(data.models),
      fold("Briefing", data.schedule ? "Your team, and when the briefing comes" : "Your team", ...teamRow(data), ...schedule),
    ].filter(Boolean));
    document.getElementById("banner").replaceChildren();
  } catch (error) {
    logError("loading the settings", error);
    Loading.failed(holder);
    document.getElementById("banner").replaceChildren(
      h("div", { class: "banner fail", text: `Cockpit could not load the settings: ${error.message}` }));
  }
}

load();
