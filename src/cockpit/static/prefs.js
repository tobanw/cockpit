// This browser's preferences in the brand menu, above Sign out, on every page: the look (UI-29) and Vim
// editing. Loads deferred after icons.js and, on the Cockpit page, after prompt-editor.js.
"use strict";

(() => {
  const list = document.querySelector(".brand-menu .menu-list");
  if (!list) return;
  const span = (cls, text) => Object.assign(document.createElement("span"), { className: cls, textContent: text });

  // The look: one entry that names both looks, the one on raised (style.css reads that from <html data-look>).
  // A press turns to the other look (look.js sets it on the page and keeps it for this browser) and the menu
  // stays open, so the user sees the page change behind it.
  const LOOK_NAMES = { game: "Game", classic: "Classic" };
  const look = document.createElement("button");
  look.type = "button";
  look.className = "look-entry";
  const label = span("menu-label", "");
  if (window.Icons) label.append(Icons.icon("look"));
  label.append("Look");
  const seg = span("look-seg", "");
  seg.setAttribute("aria-hidden", "true");
  for (const [name, words] of Object.entries(LOOK_NAMES)) {
    const part = span("", words);
    part.dataset.look = name;
    seg.append(part);
  }
  look.append(label, seg);
  const showLook = () => {
    const on = window.cockpitLook.get();
    const other = on === "game" ? "classic" : "game";
    look.setAttribute("aria-label", `Look: ${LOOK_NAMES[on].toLowerCase()} is on. Switch to ${LOOK_NAMES[other].toLowerCase()}`);
    look.title = `The ${LOOK_NAMES[on].toLowerCase()} look is on\nSwitch to the ${LOOK_NAMES[other].toLowerCase()} look`;
  };
  // A click on Game or Classic picks that look; a click anywhere else on the entry switches.
  look.addEventListener("click", (event) => {
    const picked = event.target.closest(".look-seg > [data-look]")?.dataset.look;
    window.cockpitLook.set(picked ?? (window.cockpitLook.get() === "game" ? "classic" : "game"));
    showLook();
  });

  // Vim editing for session prompts and replies. The editor (prompt-editor.js) loads only on the Cockpit
  // page; elsewhere the entry reads and writes its key, and a Cockpit tab follows through the storage event.
  const VIM_KEY = "cockpit.vim";
  const vimOn = () => {
    if (window.CockpitEditor) return window.CockpitEditor.get();
    try { return localStorage.getItem(VIM_KEY) === "true"; } catch { return false; }
  };
  const vim = document.createElement("button");
  vim.type = "button";
  vim.className = "vim-setting";
  vim.setAttribute("role", "switch");
  vim.setAttribute("aria-label", "Vim editing");
  vim.title = "Vim editing for session prompts and replies. Saved in this browser.";
  const state = span("when", "");
  vim.append(span("menu-label", "Vim editing"), state);
  const showVim = () => {
    vim.setAttribute("aria-checked", String(vimOn()));
    state.textContent = vimOn() ? "On" : "Off";
  };
  vim.addEventListener("click", () => {
    if (window.CockpitEditor) {
      window.CockpitEditor.set(!window.CockpitEditor.get());
      return;  // the editor announces cockpit:editor-setting
    }
    try { localStorage.setItem(VIM_KEY, String(!vimOn())); } catch { /* blocked storage: nothing to keep */ }
    showVim();
  });
  document.addEventListener("cockpit:editor-setting", showVim);

  // look.js applies a switch from another tab first (it loads earlier); this keeps the labels in step.
  window.addEventListener("storage", (event) => {
    if (event.key === "cockpit.look" || event.key === null) showLook();
    if (event.key === VIM_KEY || event.key === null) showVim();
  });

  showLook();
  showVim();
  list.querySelector("form").before(look, vim);
})();
