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
// user never meant.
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

  // Callers pass only requests that do the same however often they arrive: reads, the presence report,
  // an error report, a timer's start or pause. Any other action, such as a send, is not repeated: its
  // failure shows and is logged.
  // `read` takes Cockpit's answer; a connection that breaks off while it reads is tried again too.
  // A failure while the page is hidden or the browser offline (a laptop asleep, a network dropped on the
  // user's side) says nothing about Cockpit: the tries start over once the page is visible and online.
  // `giveUpAt`: the `performance.now()` after which no new try starts, or Infinity; a try already on its
  // way runs to its end.
  async function throughRestart(path, options, read, giveUpAt) {
    let tries = 0;
    let since = performance.now();
    for (;;) {
      if (performance.now() > giveUpAt) throw new TypeError("not sent: Cockpit was out of reach for all the time this request is tried");
      // The last try's failure counts only when the page is still visible and online as it fails; otherwise
      // the tries start over once it is back.
      const last = () => tries >= RESTART_WAITS_MS.length && !document.hidden && navigator.onLine;
      try {
        const response = await fetch(path, options);
        if (!AWAY.includes(response.status) || last()) return await read(response);
      } catch (failure) {
        // fetch, and a body read, reject with a TypeError when the connection to Cockpit fails.
        if (!(failure instanceof TypeError)) throw failure;
        if (last()) {
          const seconds = Math.round((performance.now() - since) / 1000);
          throw new TypeError(`${failure.message}: no connection to Cockpit in ${seconds} s of tries`, { cause: failure });
        }
      }
      if (document.hidden || !navigator.onLine) {
        await pageBack();
        tries = 0;
        since = performance.now();
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, RESTART_WAITS_MS[Math.min(tries, RESTART_WAITS_MS.length - 1)]));
      tries += 1;
    }
  }

  // Resolves once the page is visible and the browser online.
  function pageBack() {
    return new Promise((resolve) => {
      const check = () => {
        if (document.hidden || !navigator.onLine) return;
        removeEventListener("online", check);
        document.removeEventListener("visibilitychange", check);
        resolve();
      };
      addEventListener("online", check);
      document.addEventListener("visibilitychange", check);
    });
  }

  function fetchThroughRestart(path, options) {
    return throughRestart(path, options, async (response) => response, Infinity);
  }

  async function withJson(response) {
    return { response, data: await answerJson(response) };
  }

  // A read: Cockpit's answer and its body as JSON.
  function readThroughRestart(path, options) {
    return throughRestart(path, options, withJson, Infinity);
  }

  // A repeatable action that counts only soon after the user made it: tried like a read until `giveUpAt`.
  function readWithin(path, options, giveUpAt) {
    return throughRestart(path, options, withJson, giveUpAt);
  }

  // An action, tried once: Cockpit's answer and its body as JSON.
  async function readOnce(path, options) {
    return withJson(await fetch(path, options));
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
  window.readOnce = readOnce;
  window.answerJson = answerJson;
})();
