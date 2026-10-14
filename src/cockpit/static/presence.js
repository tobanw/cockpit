"use strict";

// The user's presence (SPEC SWEEP-11): input on the page tells the server the user is here, at most once a
// minute. Sweeps slow down after an hour without input or a write from the user, and stop after two. A
// tab left open sends nothing, so it does not keep the sweeps going. A pointer that only seems to
// move because the page moved under it is not input: the position has to change.

(() => {
  const REPORT_MS = 60e3;
  let reported = 0;
  let x = null;
  let y = null;

  function report() {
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
