"use strict";

// Every error a page meets reaches Cockpit's error log, where the sweep reads it (SPEC CODE-2); none
// stays only in the browser console. Uncaught errors and rejections arrive here by themselves; a catch
// that handles an error on its own (a toast, a banner) passes it to `logError` as well.
//
// A loop of errors costs little: the page sends an error the first time it meets it, and its repeats as
// one count at most once a minute, with at most 30 reports an hour in all. The server adds repeats to
// one row, so the sweep reads one line however often an error comes.
//
// A restart of Cockpit (each deploy, about a second) is no error: a request that is safe to repeat goes
// through `fetchThroughRestart`, which waits and tries again while Caddy answers 502 or the connection
// fails, and the page sees a failure only when Cockpit is still away after about 30 s of tries made while
// the page is visible and the browser online. A read goes through `readThroughRestart`, which reads the
// answer's body within the same tries: a connection that breaks off mid-body (a reload, a laptop waking)
// is tried again like one that never came up. A timer press goes through `readWithin`, which tries the
// same way but gives up a set time after the press: a press Cockpit gets much later would count time the
// user never meant. An action (a send, a hand-off, a done) goes through `sendAction`, which carries an id
// Cockpit recognises and tries again for as long as the page is open, so a flaky connection delays an action
// and never loses it (SPEC CODE-5).
//
// Cockpit's success answers are JSON: `answerJson` throws on a success whose body is not, so a page never
// works on with an empty answer in place of Cockpit's.

(() => {
  const RESTART_WAITS_MS = [500, 1000, 2000, 4000, 8000, 15000];
  const AWAY = [502, 503, 504];
  const REPEAT_MS = 60e3;
  const HOUR_MS = 3600e3;
  const PER_HOUR = 30;
  // Past this many different errors, the page counts the new ones as one.
  const DISTINCT = 200;
  const TOO_MANY = `over ${DISTINCT} different errors on this page; the later ones are only in the browser console`;
  const LOADED_AT = new Date(performance.timeOrigin).toISOString();
  // Per error, by place and message (numbers aside, as the server counts them): its report, its sightings
  // since the last report, when that went, and the timer of the next.
  const seen = new Map();
  let sends = [];

  // A try with no answer by then meets a stalled connection (a train's wifi, a phone between masts): it is
  // dropped and tried again, rather than holding the page still for minutes.
  const TRY_MS = 30e3;
  const SLOW_MS = 3000;
  // Actions on their way, by id: leaving the page asks first while any is. Those with no answer after
  // SLOW_MS or a failed try wait for a connection, and the page shows their count.
  const sending = new Set();
  const unsent = new Set();

  // Callers pass only requests that do the same however often they arrive: reads, the presence report,
  // an error report, a timer's start or pause, and actions sent with an id of their own (`sendAction`),
  // which Cockpit does once however often the id arrives.
  // `read` takes Cockpit's answer; a connection that breaks off while it reads is tried again too.
  // A read's failure while the page is hidden or the browser offline (a laptop asleep, a network dropped on
  // the user's side) says nothing about Cockpit: the tries start over once the page is visible and online.
  // `giveUpAt`: the `performance.now()` after which no new try starts, or Infinity; a try already on its
  // way runs to its end. `action`: an action's id, whose tries never give up while the page is open, or null.
  // `tryMs`: how long one try waits for its whole answer.
  async function throughRestart(path, options, read, giveUpAt, action, tryMs) {
    let tries = 0;
    let since = performance.now();
    // An action with no answer after a few seconds shows as waiting, also while its first try still hangs.
    const slow = action === null ? null : setTimeout(() => markUnsent(action, true), SLOW_MS);
    if (action !== null) sending.add(action);
    try {
      for (;;) {
        if (performance.now() > giveUpAt) throw new TypeError("not sent: Cockpit was out of reach for all the time this request is tried");
        // The last try's failure counts only when the page is still visible and online as it fails; otherwise
        // the tries start over once it is back. An action has no last try.
        const last = () => action === null && tries >= RESTART_WAITS_MS.length && !document.hidden && navigator.onLine;
        const attempt = tryOnce(tryMs);
        try {
          const response = await fetch(path, { ...options, signal: attempt.signal });
          if (!AWAY.includes(response.status) || last()) return await read(response);
        } catch (failure) {
          if (!lostConnection(failure, attempt.signal)) throw failure;
          if (last() && !attempt.backOnline()) {
            const seconds = Math.round((performance.now() - since) / 1000);
            throw new TypeError(`${failure.message}: no connection to Cockpit in ${seconds} s of tries`, { cause: failure });
          }
        } finally {
          attempt.end();
        }
        if (action !== null) markUnsent(action, true);
        // An action is sent from a hidden page too: the user pressed it and may have moved to another tab.
        if (!navigator.onLine || (action === null && document.hidden)) {
          await pageBack(action === null);
          tries = 0;
          since = performance.now();
          continue;
        }
        // The browser came back online during the try: the next try goes at once.
        if (attempt.backOnline()) continue;
        await pause(RESTART_WAITS_MS[Math.min(tries, RESTART_WAITS_MS.length - 1)]);
        tries += 1;
      }
    } finally {
      if (action !== null) {
        clearTimeout(slow);
        sending.delete(action);
        markUnsent(action, false);
      }
    }
  }

  // One try's signal: it ends the try when it outlasts `ms` (a stalled connection), or when the browser comes
  // back online, since a try that hangs across a dropped network is on a dead connection; the next try goes
  // at once. `end` clears its timer once the try is over; `backOnline` says whether the browser came back.
  function tryOnce(ms) {
    const controller = new AbortController();
    let online = false;
    const timer = setTimeout(() => controller.abort(), ms);
    const drop = () => {
      online = true;
      controller.abort();
    };
    addEventListener("online", drop);
    return {
      signal: controller.signal,
      backOnline: () => online,
      end: () => {
        clearTimeout(timer);
        removeEventListener("online", drop);
      },
    };
  }

  // fetch, and a body read, reject with a TypeError when the connection to Cockpit fails, and with an
  // AbortError when the try's own signal ended it.
  function lostConnection(failure, signal) {
    return failure instanceof TypeError || signal.aborted;
  }

  // Resolves once the browser is online and, when `visible`, the page visible.
  function pageBack(visible) {
    return new Promise((resolve) => {
      const check = () => {
        if ((visible && document.hidden) || !navigator.onLine) return;
        removeEventListener("online", check);
        document.removeEventListener("visibilitychange", check);
        resolve();
      };
      addEventListener("online", check);
      document.addEventListener("visibilitychange", check);
    });
  }

  // Waits `ms`, or less when the browser comes back online: the next try goes at once.
  function pause(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        removeEventListener("online", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      addEventListener("online", done);
    });
  }

  function markUnsent(action, waiting) {
    const before = unsent.size;
    if (waiting) unsent.add(action);
    else unsent.delete(action);
    if (unsent.size !== before) showUnsent();
  }

  // The count of actions waiting for a connection, on every page: in the header's `#unsent` where the page
  // has one, otherwise in a note of its own at the bottom of the page.
  function showUnsent() {
    let note = document.getElementById("unsent");
    if (!note) {
      if (!unsent.size) return;
      note = Object.assign(document.createElement("span"), { id: "unsent", className: "unsent unsent-floating" });
      note.setAttribute("role", "status");
      document.body.append(note);
    }
    note.hidden = unsent.size === 0;
    note.textContent = `${unsent.size} waiting to send`;
    note.title = `No connection to Cockpit: ${unsent.size === 1 ? "one of your actions waits" : `${unsent.size} of your actions wait`}`
      + " and go as soon as Cockpit answers. Closing or reloading the page drops them.";
  }

  // Leaving the page drops the actions on their way, so the browser asks first.
  addEventListener("beforeunload", (event) => {
    if (sending.size) event.preventDefault();
  });

  function fetchThroughRestart(path, options) {
    return throughRestart(path, options, async (response) => response, Infinity, null, TRY_MS);
  }

  async function withJson(response) {
    return { response, data: await answerJson(response) };
  }

  // A read: Cockpit's answer and its body as JSON.
  function readThroughRestart(path, options) {
    return throughRestart(path, options, withJson, Infinity, null, TRY_MS);
  }

  // A repeatable action that counts only soon after the user made it: tried like a read until `giveUpAt`.
  function readWithin(path, options, giveUpAt) {
    return throughRestart(path, options, withJson, giveUpAt, null, TRY_MS);
  }

  // An action (SPEC CODE-5): Cockpit's answer and its body as JSON. It carries an id of its own and is sent
  // again until Cockpit answers, for as long as the page is open; Cockpit keeps the answer to each id, so a
  // repeat after a lost answer does nothing twice. A refusal (4xx) is Cockpit's answer and comes back like
  // any other. `tryMs`: how long one try may take, longer for an upload.
  function sendAction(path, options, tryMs) {
    const action = crypto.randomUUID();
    const headers = { ...options.headers, "x-cockpit-action": action };
    return throughRestart(path, { ...options, headers }, withJson, Infinity, action, tryMs);
  }

  // The body of Cockpit's answer as JSON. An error answer may carry none (Caddy's 502 has an empty body):
  // it reads as {}, and the caller reports the status.
  async function answerJson(response) {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (failure) {
      if (!response.ok) return {};
      throw new Error(`Cockpit answered ${response.status} with no JSON: ${JSON.stringify(text.slice(0, 80))}`, { cause: failure });
    }
  }

  // The error's root: a refusal wraps Cockpit's answer as its cause.
  function root(error) {
    let inner = error;
    while (inner && inner.cause) inner = inner.cause;
    return inner;
  }

  // Sends the error's sightings since its last report as one count. With the hour's reports spent, it
  // tries again once the oldest of them is an hour old.
  function flush(entry) {
    entry.timer = null;
    const now = Date.now();
    sends = sends.filter((at) => now - at < HOUR_MS);
    if (sends.length >= PER_HOUR) {
      entry.timer = setTimeout(() => flush(entry), sends[0] + HOUR_MS - now + 1000);
      return;
    }
    sends.push(now);
    entry.sentAt = now;
    const count = entry.unsent;
    entry.unsent = 0;
    fetchThroughRestart("/api/page-errors", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...entry.report, count, loaded_at: LOADED_AT }),
    }).then((response) => {
      if (!response.ok) console.warn(`Cockpit did not log an error on this page: it answered ${response.status}`);
    }, (failure) => console.warn("Cockpit did not log an error on this page:", failure));
  }

  function logError(place, error) {
    console.error(`Cockpit, ${place}:`, error);
    try {
      const inner = root(error);
      // Cockpit's own answers: a refusal is the server's word, shown to the user; a 401 signs in again.
      // The server's failures (5xx) are errors all the same.
      if (inner && inner.status && inner.status < 500) return;
      const message = String((error && error.message) || error || "unknown error").slice(0, 2000);
      const stack = String((inner && inner.stack) || (error && error.stack) || "").slice(0, 8000);
      let key = `${place}\n${message}`.replace(/\d+/g, "N");
      let report = { page: location.pathname, place, message, stack };
      if (!seen.has(key) && seen.size >= DISTINCT) {
        key = "too many";
        report = { page: location.pathname, place: "errors.js", message: TOO_MANY, stack: "" };
      }
      let entry = seen.get(key);
      if (!entry) {
        entry = { report, unsent: 0, sentAt: -Infinity, timer: null };
        seen.set(key, entry);
      }
      entry.report.stack = report.stack;
      entry.unsent += 1;
      if (entry.timer !== null) return;
      const wait = entry.sentAt + REPEAT_MS - Date.now();
      if (wait <= 0) flush(entry);
      else entry.timer = setTimeout(() => flush(entry), wait);
    } catch (failure) {
      console.warn("Cockpit could not log the error above:", failure);
    }
  }

  addEventListener("error", (event) => {
    const where = event.filename ? `${event.filename.replace(location.origin, "")}:${event.lineno}` : "script";
    logError(`uncaught in ${where}`, event.error || event.message);
  });
  addEventListener("unhandledrejection", (event) => logError("unhandled rejection", event.reason));

  window.logError = logError;
  window.fetchThroughRestart = fetchThroughRestart;
  window.readThroughRestart = readThroughRestart;
  window.readWithin = readWithin;
  window.sendAction = sendAction;
  window.TRY_MS = TRY_MS;
  window.answerJson = answerJson;
})();
