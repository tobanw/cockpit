// Injected into every page the recorder opens: a drawn cursor (headless recordings show none), a ring on each
// click, a soft spotlight, and the title cards. Subtitles are added later by ffmpeg in a band under the page.
(() => {
  if (window.__demo || window.top !== window) return;
  const css = `
  #demo-layer { position: fixed; inset: 0; width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0;
    padding: 0; border: 0; background: transparent; overflow: visible; pointer-events: none; }
  #demo-layer::backdrop { display: none; }
  #demo-cursor { position: absolute; left: 0; top: 0; width: 26px; height: 26px; pointer-events: none;
    transform: translate(-100px, -100px); will-change: transform; filter: drop-shadow(0 2px 3px rgba(0,0,0,.35));
    transition: opacity .3s; }
  #demo-cursor svg { width: 26px; height: 26px; display: block; }
  .demo-ring { position: absolute; pointer-events: none; width: 44px; height: 44px; margin: -22px 0 0 -22px;
    border-radius: 50%; border: 3px solid rgba(180, 84, 27, .85); animation: demo-ring .55s ease-out forwards; }
  @keyframes demo-ring { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.35); opacity: 0 } }
  #demo-spot { position: absolute; pointer-events: none; border-radius: 12px; opacity: 0;
    box-shadow: 0 0 0 3px rgba(180, 84, 27, .9), 0 0 0 9999px rgba(30, 20, 12, .22);
    transition: opacity .35s, left .45s cubic-bezier(.2,.8,.2,1), top .45s cubic-bezier(.2,.8,.2,1),
      width .45s cubic-bezier(.2,.8,.2,1), height .45s cubic-bezier(.2,.8,.2,1); }
  #demo-card { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none;
    background: radial-gradient(1200px 700px at 50% 45%, #fffaf3, #f1e6d8); opacity: 0; transition: opacity .6s; }
  #demo-card.on { opacity: 1; }
  #demo-card .inner { text-align: center; transform: translateY(10px); transition: transform .9s cubic-bezier(.2,.8,.2,1); }
  #demo-card.on .inner { transform: none; }
  #demo-card .logo { width: 84px; height: 84px; border-radius: 20px; background: #b4541b; display: inline-grid; place-items: center;
    box-shadow: 0 10px 30px rgba(180,84,27,.35); margin-bottom: 26px; }
  #demo-card .logo svg { width: 48px; height: 48px; }
  #demo-card h1 { font: 600 64px/1.1 Georgia, "Source Serif 4", serif; color: #2b2420; margin: 0 0 14px; letter-spacing: -.5px; }
  #demo-card p { font: 400 26px/1.4 Inter, system-ui, sans-serif; color: #7a6d63; margin: 0; }
  #demo-mark { position: absolute; right: 0; top: 0; width: 8px; height: 8px; background: #000; }
  #demo-card ul { list-style: none; padding: 0; margin: 26px 0 0; font: 400 22px/1.7 Inter, system-ui, sans-serif; color: #2b2420; }
  `;
  const style = document.createElement("style");
  style.textContent = css;
  // Dialogs and popovers (the page beside a step, search, Add, the idle veil) sit in the browser's top layer, above
  // any z-index. The overlay is a popover of its own over the whole window, shown again whenever another element
  // joins the top layer, so it stays the last one and on top.
  const layer = document.createElement("div");
  layer.id = "demo-layer";
  layer.setAttribute("popover", "manual");
  const cursor = document.createElement("div");
  cursor.id = "demo-cursor";
  cursor.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 2.5l15 9.2-6.6 1.5 3.9 7.3-2.9 1.5-3.9-7.4L4.6 19z" fill="#fff" stroke="#1d1712" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  const spot = document.createElement("div");
  spot.id = "demo-spot";
  const card = document.createElement("div");
  card.id = "demo-card";
  // Flips between black and white at each caption change. The video's timeline drifts from the wall clock under
  // load, so make.sh reads the flips back from the frames to time the captions, then crops the corner off.
  const mark = document.createElement("div");
  mark.id = "demo-mark";
  layer.append(card, spot, cursor, mark);
  let known = "";
  const lift = () => {
    if (!layer.isConnected) return;
    const others = [...document.querySelectorAll("dialog[open], :popover-open")].filter((el) => el !== layer);
    const now = others.map((el) => el.id || el.className).join("|");
    if (now === known && layer.matches(":popover-open")) return;
    known = now;
    if (window.__demoDebug) console.log("lift", JSON.stringify(now), layer.matches(":popover-open"));
    if (layer.matches(":popover-open")) layer.hidePopover();
    layer.showPopover();
  };
  const mount = () => {
    if (!document.body) return requestAnimationFrame(mount);
    document.head.append(style);
    document.body.append(layer);
    lift();
    setInterval(lift, 50);
  };
  mount();
  let at = { x: -100, y: -100 };
  const place = () => { cursor.style.transform = `translate(${at.x - 4}px, ${at.y - 2}px)`; };
  window.__demo = {
    // Glides the cursor to x, y over ms with an ease, frame by frame, ending exactly at the target.
    move(x, y, ms) {
      const from = { ...at };
      const start = performance.now();
      return new Promise((done) => {
        const step = (now) => {
          const t = Math.min(1, (now - start) / ms);
          const e = t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
          at = { x: from.x + (x - from.x) * e, y: from.y + (y - from.y) * e };
          place();
          if (t < 1) requestAnimationFrame(step); else done();
        };
        requestAnimationFrame(step);
      });
    },
    jump(x, y) { at = { x, y }; place(); },
    ring() {
      const ring = document.createElement("div");
      ring.className = "demo-ring";
      ring.style.left = `${at.x}px`;
      ring.style.top = `${at.y}px`;
      layer.append(ring);
      setTimeout(() => ring.remove(), 700);
    },
    spot(rect, pad = 6) {
      if (!rect) { spot.style.opacity = "0"; return; }
      Object.assign(spot.style, { left: `${rect.x - pad}px`, top: `${rect.y - pad}px`, width: `${rect.width + 2 * pad}px`,
        height: `${rect.height + 2 * pad}px`, opacity: "1" });
    },
    card(title, sub, list) {
      if (!title) { card.classList.remove("on"); return; }
      const items = (list || []).map((line) => `<li>${line}</li>`).join("");
      card.innerHTML = `<div class="inner"><div class="logo"><svg viewBox="0 0 24 24" fill="#fff"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg></div><h1>${title}</h1><p>${sub || ""}</p>${items ? `<ul>${items}</ul>` : ""}</div>`;
      card.classList.add("on");
    },
    mark(n) { mark.style.background = n % 2 ? "#fff" : "#000"; },
    hideCursor(hidden) { cursor.style.opacity = hidden ? "0" : "1"; },
  };
})();
