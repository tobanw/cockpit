"use strict";

// This browser's look (SPEC CONTROL-35): System follows the device, Light and Dark hold one look. Loads first in
// every page's head, before any paint, so a page never flashes the other look. Each page, framed helpers included,
// follows a change made in another through the storage event.
(() => {
  const KEY = "cockpit.theme";
  const apply = () => {
    let theme = null;
    try { theme = localStorage.getItem(KEY); } catch { /* blocked storage: follow the device */ }
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  };
  apply();
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) apply();
  });
  document.addEventListener("cockpit:theme", apply);
})();
