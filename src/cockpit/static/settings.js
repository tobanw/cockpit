"use strict";

// The Settings page (SPEC CONTROL-35), in two parts. This browser's: the look, the key that sends a message and Vim
// editing, kept in the browser (prefs.js), so they apply at once. Cockpit's: its time zone and, with the schedule
// on in the setup, the hour the morning briefing comes and, with the weekly digest on, the digest's day and hour or
// no digest (briefing.schedule). Each schedule change sends the whole schedule. One save is in flight at a time; a
// change made meanwhile goes out once it returns, so the page ends on what Cockpit holds after the last save.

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

async function load() {
  const holder = document.getElementById("settings");
  try {
    const data = await api("GET", "/api/settings");
    Loading.settle(holder);
    const schedule = data.schedule ? form(data) : [];
    const shown = (zone) => holder.querySelectorAll(".settings-zone").forEach((span) => { span.textContent = zone.replaceAll("_", " "); });
    holder.replaceChildren(...[
      ...browserRows(),
      h("h2", { class: "settings-part", text: "Cockpit" }),
      ...zoneRow(data, shown),
      ...schedule,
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
