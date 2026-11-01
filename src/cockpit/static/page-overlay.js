"use strict";

// A shared page opens over Cockpit's page (SPEC NEXT-47): a click on a link to a page (`/pages/N`, or the Pages view's
// `/pages?id=N&step=M` that a step's links use) shows it in a layer over everything, with only the page and its few
// buttons, and the X, Escape or the browser's Back closes it to where the user was. The layer holds the Pages view
// in its overlay form (`&overlay=1`, pages.js), so comments, their quotes and the page's choices go to the step that
// opened it exactly as in the Pages view. A click with a modifier key, or the middle button, still opens a new tab.
(() => {
  let dialog = null;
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

  function open(src, title) {
    if (unwinding) {
      queued = [src, title];
      return;
    }
    if (dialog) close(false);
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
    document.body.append(dialog);
    document.documentElement.classList.add("page-overlay-open");
    dialog.showModal();
    frame.focus();
    history.pushState({ cockpitPageOverlay: true }, "", location.href);
    pushed = true;
  }

  // `back`: the close came from the X or Escape, so the history entry opening pushed goes too; Back took it already.
  function close(back) {
    if (!dialog) return;
    const leaving = dialog;
    dialog = null;
    document.documentElement.classList.remove("page-overlay-open");
    leaving.close();
    leaving.remove();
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
    if (!link || link.hasAttribute("download")) return;
    const src = overlaySrc(link);
    if (!src) return;
    event.preventDefault();
    open(src, link.textContent.trim());
  }, true);

  addEventListener("popstate", () => {
    if (!unwinding) {
      close(false);
      return;
    }
    unwinding = false;
    if (queued) {
      const [src, title] = queued;
      queued = null;
      open(src, title);
    }
  });

  // The layer's Pages view asks to close: Escape pressed in it or in the page it frames.
  addEventListener("message", (event) => {
    if (!dialog || event.origin !== location.origin) return;
    const frame = dialog.querySelector("iframe");
    if (event.source !== frame.contentWindow || !event.data || event.data.cockpitOverlay !== "close") return;
    close(true);
  });
})();
