"use strict";

// Cockpit's two looks (UI-29): the game look (UI-22), the default, and the classic look from before it.
// The user picks one in the header's brand menu (prefs.js); each browser keeps its own choice, and the game look
// stands while none is kept or storage is blocked. This script loads in <head> without defer on every
// page, so <html data-look> is set before the first paint and the other look never flashes. The looks
// differ only in skin: classic.css holds the classic look, every rule under :root[data-look="classic"].
// A switch in another tab reaches this one through the storage event.

(() => {
  const KEY = "cockpit.look";
  const LOOKS = ["game", "classic"];
  const root = document.documentElement;
  // The browser bar's colour: each look's page ground, light and dark.
  const BAR = { game: { light: "#f0f3f5", dark: "#0b0f14" }, classic: { light: "#f8f7f4", dark: "#141210" } };

  function kept() {
    try {
      const look = localStorage.getItem(KEY);
      return LOOKS.includes(look) ? look : "game";
    } catch {
      return "game";
    }
  }

  function apply(look) {
    root.dataset.look = look;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.content = BAR[look][meta.media.includes("dark") ? "dark" : "light"];
    }
  }

  apply(kept());

  window.cockpitLook = {
    get: () => root.dataset.look,
    set(look) {
      apply(look);
      try {
        localStorage.setItem(KEY, look);
      } catch {
        // Blocked storage: the look holds for this page only.
      }
    },
  };

  window.addEventListener("storage", (event) => {
    if (event.key === KEY) apply(kept());
  });
})();
