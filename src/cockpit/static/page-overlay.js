"use strict";

// A shared page opens over Cockpit's page (SPEC NEXT-47): a click on a link to a page (`/pages/N`, or the Pages view's
// `/pages?id=N&step=M` that a step's links use) shows it in a layer over everything, with only the page and its few
// buttons, and the X, Escape or the browser's Back closes it to where the user was. The layer holds the Pages view
// in its overlay form (`&overlay=1`, pages.js), so comments, their quotes and the page's choices go to the step that
// opened it exactly as in the Pages view. A click with a modifier key, or the middle button, still opens a new tab.
// Until the page has drawn, the layer stays hidden and Cockpit's page stays as it was, with a short "Opening" note
// and Cancel over it: the Pages view in the layer says when it is ready.
(() => {
  // How long the note says only "Opening" before it adds that Cockpit is slow, and before it says the page did not
  // open, with a link to open it in a tab of its own.
  const SLOW_MS = 8e3;
  const FAILED_MS = 45e3;
  let dialog = null;
  // The note over Cockpit's page while the layer waits for its page, or null once it shows.
  let wait = null;
  let waitTimers = [];
  // What had the keyboard when the user opened the page, which gets it back when they cancel the opening.
  let opener = null;
  // Whether opening pushed a history entry, which closing takes back off.
  let pushed = false;
  // A close's own Back has not arrived yet; a page opened meanwhile waits for it (`queued`), so that Back leaves it.
  let unwinding = false;
  let queued = null;

  // The overlay's address for a link, or null when the link is not to a shared page.
  function overlaySrc(link) {
    let url;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return null;
    }
    if (url.origin !== location.origin) return null;
    const own = /^\/pages\/(\d+)$/.exec(url.pathname);
    const params = new URLSearchParams();
    if (own && !url.search && !url.hash) params.set("id", own[1]);
    else if (url.pathname === "/pages" && /^\d+$/.test(url.searchParams.get("id") || "")) {
      params.set("id", url.searchParams.get("id"));
      for (const name of ["step", "comment"]) if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name));
    } else return null;
    params.set("overlay", "1");
    return `/pages?${params}`;
  }

  function open(src, title, href) {
    if (unwinding) {
      queued = [src, title, href];
      return;
    }
    if (dialog) close(false);
    opener = document.activeElement;
    const frame = document.createElement("iframe");
    frame.className = "page-overlay-frame";
    frame.src = src;
    frame.title = title || "Shared page";
    const shut = document.createElement("button");
    shut.type = "button";
    shut.className = "button small ghost page-overlay-close";
    shut.title = "Close (Esc)";
    shut.setAttribute("aria-label", "Close the page");
    shut.append(Icons.icon("x"));
    shut.addEventListener("click", () => close(true));
    dialog = document.createElement("dialog");
    dialog.className = "page-overlay";
    dialog.setAttribute("aria-label", title || "Shared page");
    dialog.append(frame, shut);
    // Escape on Cockpit's own page; the layer's frame sends its own Escape as a message.
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close(true);
    });
    // Open but invisible while the page loads, at the layer's full size: a page that measures its window as it starts
    // (a chart's width) measures the layer's, not nothing.
    dialog.classList.add("page-overlay-pending");
    document.body.append(dialog);
    dialog.show();
    // Showing the hidden dialog takes the keyboard from the link; it stays there until the page shows.
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    const name = title || "the page";
    const words = document.createElement("span");
    words.textContent = `Opening ${name}…`;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "button small ghost";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => close(false));
    wait = document.createElement("div");
    wait.className = "page-overlay-wait";
    wait.setAttribute("role", "status");
    wait.append(words, cancel);
    document.body.append(wait);
    waitTimers = [
      setTimeout(() => { words.textContent = `Still opening ${name}: Cockpit is slow right now…`; }, SLOW_MS),
      setTimeout(() => {
        const tab = document.createElement("a");
        tab.href = href;
        tab.target = "_blank";
        tab.rel = "noopener";
        tab.className = "page-overlay-tab";
        tab.textContent = "Open it in a new tab";
        tab.addEventListener("click", () => close(false));
        words.textContent = `Cockpit did not open ${name}.`;
        cancel.before(tab);
        wait.classList.add("failed");
      }, FAILED_MS),
    ];
  }

  // The page in the layer has drawn: the layer shows over Cockpit's page, with a history entry for Back to close it.
  function reveal() {
    if (!dialog || !wait) return;
    waitTimers.forEach(clearTimeout);
    wait.remove();
    wait = null;
    document.documentElement.classList.add("page-overlay-open");
    // From shown but invisible to modal: the frame stays where it is, so nothing reloads.
    dialog.close();
    dialog.classList.remove("page-overlay-pending");
    dialog.showModal();
    dialog.querySelector("iframe").focus();
    history.pushState({ cockpitPageOverlay: true }, "", location.href);
    pushed = true;
  }

  // `back`: the close came from the X or Escape, so the history entry opening pushed goes too; Back took it already.
  function close(back) {
    if (!dialog) return;
    const leaving = dialog;
    dialog = null;
    waitTimers.forEach(clearTimeout);
    wait?.remove();
    wait = null;
    document.documentElement.classList.remove("page-overlay-open");
    // The Pages view keeps a comment being written for the next layer on its page (pages.js).
    try {
      leaving.querySelector("iframe")?.contentWindow?.cockpitPagesLeaving?.();
    } catch (error) {
      logError("keeping a comment as the page closed", error);
    }
    if (leaving.open) leaving.close();
    leaving.remove();
    // The keyboard goes back to the link the page was opened from, while the main page still has it.
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    opener = null;
    if (back && pushed) {
      unwinding = true;
      history.back();
    }
    pushed = false;
    // What the user sent or chose in the layer shows on the step now. A choice still saving goes on in this
    // window (page-choices.js), and shows once saved.
    dispatchEvent(new CustomEvent("cockpit:page-closed"));
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest && event.target.closest("a[href]");
    // The failure note's own link opens the page in a tab of its own.
    if (!link || link.hasAttribute("download") || link.classList.contains("page-overlay-tab")) return;
    const src = overlaySrc(link);
    if (!src) return;
    event.preventDefault();
    open(src, link.textContent.trim(), link.href);
  }, true);

  addEventListener("popstate", () => {
    if (!unwinding) {
      close(false);
      return;
    }
    unwinding = false;
    if (queued) {
      const [src, title, href] = queued;
      queued = null;
      open(src, title, href);
    }
  });

  // The layer's Pages view says its page has drawn, or asks to close: Escape pressed in it or in the page it frames.
  addEventListener("message", (event) => {
    if (!dialog || event.origin !== location.origin) return;
    const frame = dialog.querySelector("iframe");
    if (event.source !== frame.contentWindow || !event.data) return;
    if (event.data.cockpitOverlay === "ready") reveal();
    else if (event.data.cockpitOverlay === "close") close(!wait);
  });

  // Escape while the layer waits for its page cancels the opening.
  document.addEventListener("keydown", (event) => {
    if (!wait || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close(false);
  }, true);
})();
