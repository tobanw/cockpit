"use strict";

// A shared page opens over Cockpit's page (SPEC NEXT-47): a click on a link to a page (`/pages/N`, or the Pages view's
// `/pages?id=N&step=M` that a step's links use) shows it in a layer over everything, with only the page and its few
// buttons, and the X, Escape or the browser's Back closes it to where the user was. The layer holds the Pages view
// in its overlay form (`&overlay=1`, pages.js), so comments, their quotes and the page's choices go to the step that
// opened it exactly as in the Pages view. A click with a modifier key, or the middle button, still opens a new tab.
// Until the page has drawn, the layer stays hidden and Cockpit's page stays as it was, with a short "Opening" note
// and Cancel over it: the Pages view in the layer says when it is ready.
//
// Beside the step (to-do 452): on a wide screen, a page opened from a step's card slides in from the right and the
// card moves to a column at the left, with the rest of Cockpit's page out of view. The card stays live: the user
// reads the page beside the question it answers, and the comments they leave on the page show in the card's reply
// box, whose Send takes them with the answer (`&beside=1` leaves the Pages view's own reply box out). When the card
// leaves (Send, or another step takes its place), the page closes with it. Elsewhere, and on a phone, the page
// slides over the whole window: from the right on a wide screen, from the bottom on a phone.
(() => {
  // How long the note says only "Opening" before it adds that Cockpit is slow, and before it says the page did not
  // open, with a link to open it in a tab of its own.
  const SLOW_MS = 8e3;
  const FAILED_MS = 45e3;
  // From this width a page opened from a step's card shows beside it; below it the page takes the whole window.
  const WIDE = matchMedia("(min-width: 1100px)");
  const PHONE = matchMedia("(max-width: 700px)");
  const STILL = matchMedia("(prefers-reduced-motion: reduce)");
  const EASE = "cubic-bezier(.2, .8, .2, 1)";
  const IN_MS = 320;
  const OUT_MS = 220;
  // The sections of Cockpit's page whose step cards a page can open beside.
  const CARD_HOMES = ["next", "queue"];
  let dialog = null;
  // The note over Cockpit's page while the layer waits for its page, or null once it shows.
  let wait = null;
  let waitTimers = [];
  // What had the keyboard when the user opened the page, which gets it back when the page closes; and where its link
  // sits on a step's card ({stepId, home, href}), to find it again after a redraw of Cockpit's page drew it anew.
  let opener = null;
  let openerPlace = null;
  // Whether opening pushed a history entry, which closing takes back off.
  let pushed = false;
  // A close's own Back has not arrived yet; a page opened meanwhile waits for it (`queued`), so that Back leaves it.
  let unwinding = false;
  let queued = null;
  // The step the shown or opening page sits beside, {stepId, home}, or null for a page over the whole window.
  let beside = null;
  // Whether Cockpit's page is laid out with the step's card at the left (html.page-beside).
  let besideShown = false;
  // Where the user had scrolled Cockpit's page before the card moved to the left, for when it moves back; and where
  // they have scrolled the column at the left, which a redraw of the card keeps.
  let scrolled = 0;
  let columnTop = 0;
  let observer = null;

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
    return params;
  }

  // The step's card in a section of Cockpit's page, leaving out the copies a close or Send flies off the page.
  function cardIn(home, stepId) {
    const section = document.getElementById(home);
    if (!section) return null;
    return [...section.querySelectorAll(`[data-step="${stepId}"]`)].find((el) => !el.closest(".motion-ghost, .close-copy")) || null;
  }

  // The step a link sits in, when the page it opens can show beside that step's card: a wide screen, the link in
  // the card itself, and the page opened for that step.
  function besideFor(link, params) {
    const stepId = params.get("step");
    if (!WIDE.matches || !stepId) return null;
    for (const home of CARD_HOMES) {
      const card = cardIn(home, stepId);
      if (card && card.contains(link)) return { stepId, home };
    }
    return null;
  }

  // Marks the card and the elements that hold it, so the stylesheet shows only them in the column at the left.
  // A redraw of Cockpit's page draws the card anew, so this runs again after each one; it returns the card.
  function markPath() {
    const marked = document.querySelector(".beside-card");
    if (marked && beside && marked.dataset.step === beside.stepId && marked.closest(`#${beside.home}`)) return marked;
    unmark();
    const card = beside && cardIn(beside.home, beside.stepId);
    if (!card) return null;
    card.classList.add("beside-card");
    const main = card.closest("main");
    for (let el = card.parentElement; el && main.contains(el); el = el.parentElement) el.classList.add("beside-path");
    return card;
  }

  function unmark() {
    for (const el of document.querySelectorAll(".beside-path, .beside-card")) el.classList.remove("beside-path", "beside-card");
  }

  function animate(el, frames, ms, id) {
    if (!el || STILL.matches) return Promise.resolve();
    return el.animate(frames, { duration: ms, easing: EASE, id }).finished.catch(() => {});
  }

  // Moves the card between its place on Cockpit's page and the column at the left, sliding from where it was.
  function layOut(on) {
    if (on === besideShown) return;
    const before = beside && cardIn(beside.home, beside.stepId);
    const from = before && before.getBoundingClientRect();
    if (on) scrolled = scrollY;
    besideShown = on;
    document.documentElement.classList.toggle("page-beside", on);
    dispatchEvent(new CustomEvent("cockpit:layout-moved"));
    const card = on ? markPath() : before;
    if (!on) {
      unmark();
      scrollTo(0, scrolled);
    }
    if (!card || !from) return;
    const to = card.getBoundingClientRect();
    animate(card, [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: "none" }], IN_MS, "beside-slide");
  }

  // The card's column follows each redraw of Cockpit's page, keeping where the user scrolled it. app.js calls this
  // inside its redraw, so the new card is in the column before anything measures it.
  function placeCard() {
    if (!besideShown || !beside || !markPath()) return;
    const column = document.querySelector("main.layout");
    if (column && column.scrollTop !== columnTop) column.scrollTop = columnTop;
  }

  // The observer catches every other change; once the card is gone (Send, Dismiss, another step in its place), the
  // page goes with it.
  function follow() {
    if (!beside) return;
    if (besideShown ? markPath() : cardIn(beside.home, beside.stepId)) placeCard();
    else close(true);
  }

  function watchCard() {
    observer = new MutationObserver(follow);
    observer.observe(document.querySelector("main") || document.body, { childList: true, subtree: true });
  }

  function stopWatching() {
    observer?.disconnect();
    observer = null;
  }

  // The frame the layer shows, and the one loading to take its place (a swap), or null.
  const shownFrame = () => dialog && dialog.querySelector("iframe.page-overlay-frame:not(.page-overlay-next)");
  const nextFrame = () => dialog && dialog.querySelector("iframe.page-overlay-next");

  function makeFrame(params, title) {
    const frame = document.createElement("iframe");
    frame.className = "page-overlay-frame";
    frame.src = `/pages?${params}`;
    // The frame's name for screen readers; a title would show as a hover label over the whole page (motion.js).
    frame.setAttribute("aria-label", title || "Shared page");
    return frame;
  }

  // Another page from the card the shown page sits beside: it loads hidden in the same layer and takes the shown
  // one's place once it has drawn. The shown page keeps a comment being written first, so the new one starts with
  // it; a page still loading from an earlier click gives way.
  function swapTo(params, title) {
    params.set("beside", "1");
    nextFrame()?.remove();
    keepComment(shownFrame());
    const frame = makeFrame(params, title);
    frame.classList.add("page-overlay-next");
    dialog.append(frame);
  }

  function swapped(frame) {
    const old = shownFrame();
    // What the user wrote on the shown page while this one loaded goes over too.
    keepComment(old);
    try {
      frame.contentWindow?.cockpitPagesTake?.();
    } catch {
      // A frame Cockpit cannot reach: it keeps the comments it read at its start.
    }
    frame.classList.remove("page-overlay-next");
    old?.remove();
    dialog.setAttribute("aria-label", frame.getAttribute("aria-label"));
    frame.focus();
    animate(frame, [{ opacity: 0 }, { opacity: 1 }], OUT_MS);
  }

  function open(params, title, href, nextBeside, place) {
    if (unwinding) {
      queued = [params, title, href, nextBeside, place];
      return;
    }
    if (dialog && !wait && beside && nextBeside && nextBeside.stepId === beside.stepId && nextBeside.home === beside.home) {
      swapTo(params, title);
      return;
    }
    // Another page in place of the shown one keeps its history entry: one Back still closes the layer.
    if (dialog) {
      const had = pushed;
      close(false);
      pushed = had;
    }
    beside = nextBeside;
    if (beside) params.set("beside", "1");
    opener = document.activeElement;
    openerPlace = place;
    const frame = makeFrame(params, title);
    const shut = document.createElement("button");
    shut.type = "button";
    shut.className = "button small ghost page-overlay-close";
    shut.title = "Close (Esc)";
    shut.setAttribute("aria-label", "Close the page");
    shut.append(Icons.icon("x"));
    shut.addEventListener("click", () => close(true));
    dialog = document.createElement("dialog");
    dialog.className = `page-overlay${beside ? " page-overlay-beside" : ""}`;
    dialog.setAttribute("aria-label", title || "Shared page");
    dialog.append(frame, shut);
    // Escape on Cockpit's own page; the layer's frame sends its own Escape as a message.
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close(true);
    });
    // Open but invisible while the page loads, at the size it shows at: a page that measures its window as it starts
    // (a chart's width) measures the layer's, not nothing.
    dialog.classList.add("page-overlay-pending");
    document.body.append(dialog);
    dialog.show();
    // Showing the hidden dialog takes the keyboard from the link; it stays there until the page shows.
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    if (beside && !observer) watchCard();
    const name = title || "the page";
    const words = document.createElement("span");
    words.textContent = `Opening ${name}…`;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "button small ghost";
    cancel.textContent = "Cancel";
    // A page loading in place of a shown one keeps that one's history entry, which cancelling takes back too.
    cancel.addEventListener("click", () => close(true));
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
        tab.addEventListener("click", () => close(true));
        words.textContent = `Cockpit did not open ${name}.`;
        cancel.before(tab);
        wait.classList.add("failed");
      }, FAILED_MS),
    ];
  }

  // The Pages view keeps a comment being written for the next layer on its page (pages.js).
  function keepComment(frame) {
    try {
      frame?.contentWindow?.cockpitPagesLeaving?.();
    } catch (error) {
      logError("keeping a comment as the page closed", error);
    }
  }

  // The page in the layer has drawn: the layer slides in over Cockpit's page, or beside the step, with a history
  // entry for Back to close it.
  function reveal() {
    if (!dialog || !dialog.classList.contains("page-overlay-pending")) return;
    waitTimers.forEach(clearTimeout);
    wait?.remove();
    wait = null;
    document.documentElement.classList.add("page-overlay-open");
    // From shown but invisible to shown: the frame stays where it is, so nothing reloads. Beside the step the layer
    // is not modal, so the card at the left takes clicks and typing.
    dialog.close();
    dialog.classList.remove("page-overlay-pending");
    if (beside) dialog.show(); else dialog.showModal();
    shownFrame().focus();
    if (beside) layOut(true);
    const from = beside || !PHONE.matches ? "translateX(100%)" : "translateY(100%)";
    animate(dialog, [{ transform: from }, { transform: "none" }], IN_MS);
    if (!pushed) {
      history.pushState({ cockpitPageOverlay: true }, "", location.href);
      pushed = true;
    }
  }

  // `back`: the close came from the X or Escape, so the history entry opening pushed goes too; Back took it already.
  function close(back) {
    if (!dialog) return;
    const leaving = dialog;
    const shown = !leaving.classList.contains("page-overlay-pending");
    dialog = null;
    waitTimers.forEach(clearTimeout);
    wait?.remove();
    wait = null;
    const wasBeside = besideShown;
    stopWatching();
    keepComment(leaving.querySelector("iframe.page-overlay-frame:not(.page-overlay-next)"));
    const to = wasBeside || !PHONE.matches ? "translateX(100%)" : "translateY(100%)";
    const gone = () => {
      if (leaving.open) leaving.close();
      leaving.remove();
      if (!dialog) document.documentElement.classList.remove("page-overlay-open");
    };
    if (shown) {
      // The layer takes no more clicks while it slides away.
      leaving.inert = true;
      animate(leaving, [{ transform: "none" }, { transform: to }], OUT_MS).then(gone);
    } else gone();
    layOut(false);
    beside = null;
    // The keyboard goes back to the link the page was opened from, while the main page still has it; a redraw may
    // have drawn that link anew on its card.
    const link = opener && opener.isConnected ? opener : openerPlace && [...(cardIn(openerPlace.home, openerPlace.stepId)
      ?.querySelectorAll(`a[href="${CSS.escape(openerPlace.href)}"]`) || [])].find((each) => each.getClientRects().length > 0);
    if (link) link.focus({ preventScroll: true });
    opener = null;
    openerPlace = null;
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
    const params = overlaySrc(link);
    if (!params) return;
    event.preventDefault();
    const card = link.closest("[data-step]");
    const home = card && CARD_HOMES.find((id) => card.closest(`#${id}`));
    const place = home ? { stepId: card.dataset.step, home, href: link.getAttribute("href") } : null;
    open(params, link.textContent.trim(), link.href, besideFor(link, params), place);
  }, true);

  addEventListener("popstate", () => {
    if (!unwinding) {
      close(false);
      return;
    }
    unwinding = false;
    if (queued) {
      const [params, title, href, nextBeside, place] = queued;
      queued = null;
      open(params, title, href, nextBeside, place);
    }
  });

  // The layer's Pages view says its page has drawn, asks to close (Escape pressed in it or in the page it frames),
  // or says the user's comments on the page changed, which the step's card beside it shows.
  addEventListener("message", (event) => {
    if (!dialog || event.origin !== location.origin || !event.data) return;
    const frame = [...dialog.querySelectorAll("iframe")].find((each) => event.source === each.contentWindow);
    if (!frame) return;
    const next = frame.classList.contains("page-overlay-next");
    if (event.data.cockpitOverlay === "ready") {
      if (next) swapped(frame);
      else reveal();
    } else if (event.data.cockpitOverlay === "close") close(true);
    else if (event.data.cockpitOverlay === "changed") dispatchEvent(new CustomEvent("cockpit:page-changed"));
  });

  // A comment deleted from the card's reply box leaves the page's comment column too, and that of a page loading
  // in its place.
  addEventListener("cockpit:page-comments-changed", () => {
    for (const frame of dialog ? dialog.querySelectorAll("iframe") : []) frame.contentWindow?.postMessage({ cockpitOverlay: "reload" }, location.origin);
  });

  // The column at the left keeps where the user scrolled it through redraws of the card (follow).
  document.addEventListener("scroll", (event) => {
    if (besideShown && event.target instanceof Element && event.target.matches("main.layout")) columnTop = event.target.scrollTop;
  }, { capture: true, passive: true });

  // Escape while the layer waits for its page cancels the opening.
  document.addEventListener("keydown", (event) => {
    if (!wait || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close(true);
  }, true);

  // Beside the step the layer is not modal, so Escape on the card closes it, unless the user is writing or a menu
  // on the card takes it.
  document.addEventListener("keydown", (event) => {
    if (!besideShown || wait || event.key !== "Escape" || event.defaultPrevented) return;
    if (event.target.closest && event.target.closest("textarea, input, select, [contenteditable], details[open]")) return;
    close(true);
  });

  // A window narrowed below the width for two columns: the page takes the whole window.
  WIDE.addEventListener("change", () => {
    if (!WIDE.matches && beside) close(true);
  });

  window.PageOverlay = {
    // The step whose card a page shows beside, or null.
    besideStep: () => (besideShown && beside ? Number(beside.stepId) : null),
    // Cockpit's page has drawn its sections anew (app.js, inside the redraw).
    redrawn: placeCard,
  };
})();
