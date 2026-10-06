"use strict";

// Icons for Cockpit's pages: strokes on a 16 px grid in the text colour, drawn inline
// (no icon font). Load it before the page's script; Icons.icon("check") gives an <svg>
// with the classes "icon icon-check", which style.css sizes and colours.

(() => {
  const PATHS = {
    check: "M3.5 8.5l3 3 6-7",
    x: "M4.5 4.5l7 7M11.5 4.5l-7 7",
    clock: "M8 4.5V8l2.5 1.5M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z",
    pause: "M6 3.5v9M10 3.5v9",
    timer: "M6.5 1.5h3M8 1.5v2.5M8 6.5V9l1.8 1.2M13 9A5 5 0 1 1 3 9a5 5 0 0 1 10 0z",
    pin: "M10 2.5l3.5 3.5M11.75 4.25L8.5 7.5l-3-.5-1 1 4.5 4.5 1-1-.5-3 3.25-3.25M6.25 9.75L2.5 13.5",
    up: "M8 13V3.5M4 7.5l4-4 4 4",
    down: "M8 3v9.5M4 8.5l4 4 4-4",
    more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
    send: "M14 2L7.2 8.8M14 2l-4.3 12-2.5-5.2L2 6.3z",
    play: "M5 3.5v9l7.5-4.5z",
    handoff: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4",
    feedback: "M3 3h10a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7.5L4.5 14v-2.5H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
    copy: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
    back: "M6 3.5L2.5 7 6 10.5M2.5 7h7a4 4 0 0 1 0 8H8",
    archive: "M2 3h12v3H2zM3 6v7h10V6M6.5 8.5h3",
    retry: "M13.5 8a5.5 5.5 0 1 1-1.7-4M13.5 2v3h-3",
    plus: "M8 3v10M3 8h10",
    reply: "M6.5 4L3 7.5 6.5 11M3 7.5h6a4 4 0 0 1 4 4V13",
    shield: "M8 1.8l5 2v4.2c0 3-2.2 5.2-5 6.2-2.8-1-5-3.2-5-6.2V3.8zM5.8 8l1.6 1.6 2.9-3.2",
    ban: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM3.8 3.8l8.4 8.4",
    alert: "M8 2.2l6.2 11.3H1.8zM8 6.5v3M8 11.5v.01",
    chat: "M3 3h10a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7.5L4.5 14v-2.5H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM5.5 7.25h.01M8 7.25h.01M10.5 7.25h.01",
    layers: "M8 2l6 3.2-6 3.2-6-3.2zM2 8.3l6 3.2 6-3.2M2 11.3l6 3.2 6-3.2",
    target: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z",
    chevron: "M4.5 6.5L8 10l3.5-3.5",
    wider: "M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5L9.5 6.5M2.5 13.5l4-4",
    narrower: "M13.5 2.5L9.5 6.5M9.5 3v3.5H13M2.5 13.5l4-4M3 9.5h3.5V13",
    info: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM8 7.5v3.25M8 5.25v.01",
    arrow: "M3 8h9.5M9 4.5L12.5 8 9 11.5",
    terminal: "M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 10h2.5",
    unlinked: "M7 4.5l1.2-1.2a2.6 2.6 0 0 1 3.7 3.7L10.7 8.2M9 11.5l-1.2 1.2a2.6 2.6 0 0 1-3.7-3.7L5.3 7.8M2.5 2.5l11 11",
    bookmark: "M4.5 2.5h7v11L8 11l-3.5 2.5z",
    pencil: "M10.5 3l2.5 2.5-7.5 7.5L2.5 13.5l.5-3zM9 4.5l2.5 2.5",
    bolt: "M9 1.8L3.5 9.2H8l-1 5 5.5-7.4H8z",
    blocks: "M2 5h12v4H2zM5.5 5l-2 4M9.5 5l-2 4M13.5 5l-2 4M4 9v4.5M12 9v4.5",
    sort: "M5 2.5v11M2.5 11L5 13.5 7.5 11M11 13.5v-11M8.5 5L11 2.5 13.5 5",
    "bars-low": "M4 13v-2.5",
    "bars-normal": "M4 13v-2.5M8 13V8",
    "bars-high": "M4 13v-2.5M8 13V8M12 13V5",
    slack: "M6 2.5l-1.5 11M11.5 2.5L10 13.5M2.5 6h11M2 10h11",
    github: "M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6M6 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM6 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM13 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z",
    linear: "M2.3 9.6l4.1 4.1M2.1 6.5l7.4 7.4M3.3 3.9l8.8 8.8M6.1 2.3a6 6 0 0 1 7.6 7.6",
    link: "M6.5 9.5l3-3M7 4.5l1.2-1.2a2.6 2.6 0 0 1 3.7 3.7L10.7 8.2M9 11.5l-1.2 1.2a2.6 2.6 0 0 1-3.7-3.7L5.3 7.8",
    doc: "M4 2h5.5L12 4.5V14H4zM9.5 2v2.5H12M6 8h4M6 10.5h4",
    image: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10.5 6.5h.01",
    logout: "M6.5 2.5h-3.5v11h3.5M10.5 5l3 3-3 3M13.5 8H6.5",
  };
  const SVG_NS = "http://www.w3.org/2000/svg";

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `icon icon-${name}`);
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    // An unknown name draws an empty icon; the error names it.
    if (!PATHS[name]) {
      console.error(`Icons: no icon named ${name}`);
      return svg;
    }
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", PATHS[name]);
    svg.append(path);
    return svg;
  }

  window.Icons = Object.freeze({ icon });
})();
