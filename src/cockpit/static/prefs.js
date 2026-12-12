// This browser's preferences (SPEC CONTROL-35): the look (theme.js applies it), the key that sends a message, and
// Vim editing (editor-loader.js). The Settings page sets them; each is kept in this browser's storage, so a page in
// another tab or frame follows a change through the storage event. The brand menu gets the Settings page's entry,
// above Sign out, on every page. Loads deferred; on the Cockpit page after prompt-editor.js.
"use strict";

(() => {
  const KEYS = { theme: "cockpit.theme", send: "cockpit.send", vim: "cockpit.vim" };
  const THEMES = ["system", "light", "dark"];
  const SENDS = ["mod-enter", "enter"];
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => {
    try { localStorage.setItem(key, value); } catch { /* blocked storage: this page keeps the choice until it closes */ }
  };
  let send = read(KEYS.send);
  // A phone's keyboard has no Shift+Enter for a new line, so its Enter always starts one.
  const touch = matchMedia("(hover: none) and (pointer: coarse)");

  const modelKey = (provider) => "cockpit.hiddenModels." + provider;
  function hiddenModels(provider) {
    try {
      const saved = JSON.parse(read(modelKey(provider)));
      if (Array.isArray(saved)) return saved;
    } catch { /* use initial choices */ }
    return provider === "codex" ? ["gpt-6.2-astra"] : [];
  }

  window.CockpitPrefs = {
    // Keep unknown IDs across catalog changes, but never leave a provider without a choice.
    visibleModels(provider, names) {
      const hidden = new Set(hiddenModels(provider));
      const visible = names.filter((name) => !hidden.has(name));
      return new Set(visible.length ? visible : names.slice(0, 1));
    },
    setVisibleModels(provider, names, visible) {
      const absent = hiddenModels(provider).filter((name) => !names.includes(name));
      localStorage.setItem(modelKey(provider), JSON.stringify([...absent, ...names.filter((name) => !visible.has(name))]));
    },
    theme: () => (THEMES.includes(read(KEYS.theme)) ? read(KEYS.theme) : "system"),
    setTheme(theme) {
      write(KEYS.theme, THEMES.includes(theme) ? theme : "system");
      document.dispatchEvent(new Event("cockpit:theme"));
    },
    sendKey: () => (SENDS.includes(send) ? send : "mod-enter"),
    setSendKey(key) {
      send = SENDS.includes(key) ? key : "mod-enter";
      write(KEYS.send, send);
    },
    // Whether a keydown in a message box sends it: Cmd/Ctrl+Enter always does; with Enter to send, so does Enter
    // alone, and Shift+Enter starts a new line. Never while an input method composes a word.
    sends(event) {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return false;
      if (event.metaKey || event.ctrlKey) return true;
      return this.sendKey() === "enter" && !event.shiftKey && !event.altKey && !touch.matches;
    },
    vim() {
      if (window.CockpitEditor) return window.CockpitEditor.get();
      return read(KEYS.vim) === "true";
    },
    // The editor (editor-loader.js) loads only on the Cockpit page; elsewhere this writes its key, and a Cockpit tab
    // follows through the storage event.
    setVim(on) {
      if (window.CockpitEditor) window.CockpitEditor.set(on);
      else write(KEYS.vim, String(Boolean(on)));
    },
  };
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(modelKey(""))) document.dispatchEvent(new Event("cockpit:models"));
    if (event.key === KEYS.send || event.key === null) send = read(KEYS.send);
  });

  const list = document.querySelector(".brand-menu .menu-list");
  if (!list) return;
  const settings = document.createElement("a");
  settings.href = "/settings";
  if (location.pathname === "/settings") settings.setAttribute("aria-current", "page");
  const label = Object.assign(document.createElement("span"), { className: "menu-label", textContent: "Settings" });
  label.prepend(Icons.icon("tune"));
  settings.append(label);
  list.querySelector("form").before(settings);
})();
