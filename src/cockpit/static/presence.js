"use strict";

// The user's presence (SPEC SWEEP-11): input on the page tells the server the user is here, at most once a
// minute. Sweeps slow down after an hour without input or a write from the user, and stop after two. A
// tab left open sends nothing, so it does not keep the sweeps going. A pointer that only seems to
// move because the page moved under it is not input: the position has to change.
// Only input on a page that has focus counts: a pointer passing over a Cockpit window behind another one is not
// the user working on Cockpit. Such input is also activity for the running timer (SPEC TRACK-5): the page hears
// it as a `cockpit:input` event, and other Cockpit tabs read its time under ACTIVITY_KEY, written at most once a
// second. The page cancels the event while it checks a stretch without activity before the input: the input then
// goes neither to other tabs nor to the server yet, so what they hold is other pages' activity.

(() => {
  const REPORT_MS = 60e3;
  const ACTIVITY_KEY = "cockpit.activity";
  const ACTIVITY_MS = 1e3;
  let reported = 0;
  let stored = 0;
  let x = null;
  let y = null;

  // Whether the input counts now.
  function active() {
    if (!dispatchEvent(new Event("cockpit:input", { cancelable: true }))) return false;
    const now = Date.now();
    if (now - stored < ACTIVITY_MS) return true;
    stored = now;
    try {
      localStorage.setItem(ACTIVITY_KEY, String(now));
    } catch {
      // Private windows and blocked storage: other tabs see this one's activity only through the server then.
    }
    return true;
  }

  function report() {
    if (!document.hasFocus() || !active()) return;
    const now = Date.now();
    if (now - reported < REPORT_MS) return;
    reported = now;
    fetchThroughRestart("/api/presence", { method: "POST", credentials: "same-origin" })
      .then((response) => { if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status }); })
      .catch((error) => {
        reported = 0;
        logError("reporting your presence", error);
      });
  }

  for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) {
    addEventListener(type, report, { capture: true, passive: true });
  }
  addEventListener("pointermove", (event) => {
    if (event.screenX === x && event.screenY === y) return;
    x = event.screenX;
    y = event.screenY;
    report();
  }, { capture: true, passive: true });
})();
