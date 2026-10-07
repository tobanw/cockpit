"use strict";

// Pixel art for Cockpit's pages. Each sprite below is drawn as rows of "#" (a lit pixel), "+" (a
// half-lit one, for a visor, goggles or a window: the mark's colour at 45 %) and "." (an empty one).
// This script turns each into an SVG mask and sets it on :root as --px-NAME;
// pixel.css paints the masks in a theme colour, one CSS pixel per sprite pixel for the small marks
// beside 11 px text (the pixel font's own grid) and two for the characters (robots, the brand, the
// group sprites). It loads in <head> without defer, so the masks are there at the first paint.
//
// It also plays the two animations that answer Fela's own click: Update's arrow turns once, and
// Archive leaves a short sparkle where Fela clicked it. Each plays once and rests. Nothing moves on
// its own (UI-16, UI-23): a robot hops on hover (pixel.css), and nothing plays with reduced motion.

(() => {
  const SPRITES = {
    // The brand: a swept-wing jet seen from above, on the master-caution key.
    plane: [
      "....#....",
      "...###...",
      "...###...",
      "..#####..",
      ".#######.",
      "#########",
      "#..###..#",
      "...###...",
      "..#####..",
    ],

    // Section emblems, 9 x 8, beside the 11 px headings (cap height 8).
    stop: [
      "..#####..",
      ".###.###.",
      "####.####",
      "####.####",
      "####.####",
      "#########",
      ".###.###.",
      "..#####..",
    ],
    // A goal: the aim, as on the goal counts and the goal menus.
    goal: [
      "...###...",
      "..#...#..",
      ".#..#..#.",
      ".#.###.#.",
      ".#..#..#.",
      "..#...#..",
      "...###...",
      ".........",
    ],
    // An item: a page with its corner folded, as on the log's item entries.
    item: [
      ".#####...",
      ".#...##..",
      ".#....##.",
      ".#.###.#.",
      ".#.....#.",
      ".#.###.#.",
      ".#.....#.",
      ".#######.",
    ],
    bubble: [
      ".#######.",
      "#########",
      "##.#.#.##",
      "#########",
      ".#######.",
      "..##.....",
      "..#......",
      ".........",
    ],
    mail: [
      "#########",
      "##.....##",
      "#.#...#.#",
      "#..#.#..#",
      "#...#...#",
      "#.......#",
      "#########",
      ".........",
    ],
    bars: [
      ".......##",
      ".......##",
      "....##.##",
      "....##.##",
      ".##.##.##",
      ".##.##.##",
      ".##.##.##",
      ".........",
    ],
    hourglass: [
      "#########",
      ".#.....#.",
      "..#...#..",
      "...#.#...",
      "...#.#...",
      "..#####..",
      ".#######.",
      "#########",
    ],
    key: [
      ".###.....",
      "#...#....",
      "#...#####",
      "#...#.#.#",
      ".###..#.#",
      ".........",
      ".........",
      ".........",
    ],

    // Group sprites, 7 x 7 at twice the size, before All work's group names.
    pilot: [
      "..###..",
      ".#####.",
      ".++#++.",
      "..###..",
      ".......",
      ".#####.",
      "#######",
    ],
    robot: [
      "...+...",
      ".#####.",
      ".#.#.#.",
      ".#####.",
      ".#+++#.",
      "..#.#..",
      ".##.##.",
    ],
    bug: [
      ".#...#.",
      "..#.#..",
      ".##+##.",
      "##.+.##",
      ".##+##.",
      "##.+.##",
      "..#+#..",
    ],
    people: [
      ".#...#.",
      "###.###",
      ".#...#.",
      "###.###",
      "###.###",
      "###.###",
      ".......",
    ],
    rocket: [
      "...#...",
      "..###..",
      "..#+#..",
      "..###..",
      ".#####.",
      "##.#.##",
      "...+...",
    ],
    ghost: [
      "..###..",
      ".#####.",
      "#+.#+.#",
      "#######",
      "#######",
      "#######",
      "#.#.#.#",
    ],
    waypoint: [
      "...#...",
      "..###..",
      ".##.##.",
      "##...##",
      ".##.##.",
      "..###..",
      "...#...",
    ],
    finish: [
      "##.#.#.",
      "#.#.#.#",
      "##.#.#.",
      "#.#.#.#",
      "#......",
      "#......",
      "#......",
    ],
    // The queue's groups: ready next is a stack of prepared cards, snoozed an hourglass with its sand
    // run down; closed is the finish flag above.
    stack: [
      "..#####",
      "..#...#",
      "#####.#",
      "#...#.#",
      "#...###",
      "#...#..",
      "#####..",
    ],
    sand: [
      "#######",
      ".#...#.",
      "..#.#..",
      "...#...",
      "..#+#..",
      ".#+++#.",
      "#######",
    ],
    // The pilot looking over Next up's placard while nothing waits: helmet, visor, and both hands on
    // the placard's top edge. 9 x 4 at twice the size; the placard hides the rest of him.
    peek: [
      "...###...",
      "..#####..",
      "..++#++..",
      "##.###.##",
    ],
    // Done this week: the week's finished work as a cup.
    trophy: [
      ".#####.",
      "#######",
      "#.###.#",
      ".#####.",
      "..###..",
      "...#...",
      ".#####.",
    ],

    // Stage marks, 7 x 7 at one CSS pixel, in a stage chip: the launch sequence from planning to prod.
    "stage-planning": [
      "...#...",
      "..#.#..",
      ".#...#.",
      "#.....#",
      ".#...#.",
      "..#.#..",
      "...#...",
    ],
    "stage-building": [
      ".##....",
      "####...",
      ".####..",
      "..#.#..",
      ".....#.",
      "......#",
      ".......",
    ],
    "stage-review": [
      ".###...",
      "#...#..",
      "#...#..",
      "#...#..",
      ".####..",
      "....##.",
      ".....##",
    ],
    "stage-dev": [
      "...#...",
      "..###..",
      "..#.#..",
      "..###..",
      ".#####.",
      ".#...#.",
      "#######",
    ],
    "stage-staging": [
      "...#...",
      "..###..",
      "..#.#..",
      "..###..",
      ".#####.",
      "...#...",
      "..#.#..",
    ],
    "stage-prod": [
      "...#...",
      "...#...",
      "#######",
      ".#####.",
      "..###..",
      ".##.##.",
      "##...##",
    ],
    "stage-done": [
      "##.#.#.",
      "#.#.#.#",
      "##.#.#.",
      "#.#.#.#",
      "#......",
      "#......",
      "#......",
    ],

    // Session robots, 8 x 8 at twice the size: awake, dozing (its turn ended) and switched off.
    "robot-on": [
      "...++...",
      ".######.",
      ".#.##.#.",
      ".#.##.#.",
      ".######.",
      ".#++++#.",
      ".######.",
      ".#....#.",
    ],
    "robot-doze": [
      "........",
      ".######.",
      ".######.",
      ".#.##.#.",
      ".######.",
      ".######.",
      ".######.",
      ".#....#.",
    ],
    "robot-off": [
      "........",
      ".######.",
      ".######.",
      ".######.",
      ".######.",
      ".######.",
      ".######.",
      ".#....#.",
    ],

    // Goals, 7 x 7 at one CSS pixel: a paused goal's place, and the aim mark before how many items
    // serve a goal.
    pause: [
      ".......",
      ".##.##.",
      ".##.##.",
      ".##.##.",
      ".##.##.",
      ".##.##.",
      ".......",
    ],
    // The goals' add box: a plus in the place column.
    plus: [
      ".......",
      "...#...",
      "...#...",
      ".#####.",
      "...#...",
      "...#...",
      ".......",
    ],
    aim: [
      "..###..",
      ".#...#.",
      "#..#..#",
      "#.###.#",
      "#..#..#",
      ".#...#.",
      "..###..",
    ],

    // Nothing waits for Fela: a clear radar scope, 13 x 13 at twice the size, its sweep line still.
    // pixel.css adds one blue blip per working session.
    scope: [
      "....#####....",
      "..##.....##..",
      ".#.........#.",
      ".#....+..+.#.",
      "#.......#...#",
      "#......#....#",
      "#..+..#...+.#",
      "#...........#",
      "#...........#",
      ".#....+....#.",
      ".#.........#.",
      "..##.....##..",
      "....#####....",
    ],

    // A disclosure's triangle, 7 x 7 so that turning it a quarter keeps it on the pixel grid.
    tri: [
      ".......",
      "..#....",
      "..##...",
      "..###..",
      "..##...",
      "..#....",
      ".......",
    ],

    // Priority: a signal meter, 11 x 8: three bars, of which pixel.css lights one to three; urgent is
    // the alert sign.
    "prio-bars": [
      "........###",
      "........###",
      "....###.###",
      "....###.###",
      "###.###.###",
      "###.###.###",
      "###.###.###",
      "###.###.###",
    ],
    "prio-urgent": [
      ".....#.....",
      "....###....",
      "...##.##...",
      "...##.##...",
      "..###.###..",
      "..#######..",
      ".####.####.",
      "###########",
    ],
  };

  // Frames side by side, for an animation that steps through them.
  const STRIPS = {
    sparkle: [
      [
        ".......",
        ".......",
        "...#...",
        "..###..",
        "...#...",
        ".......",
        ".......",
      ],
      [
        "...#...",
        "...#...",
        "..###..",
        "###.###",
        "..###..",
        "...#...",
        "...#...",
      ],
      [
        "#..#..#",
        ".......",
        ".......",
        "#.....#",
        ".......",
        ".......",
        "#..#..#",
      ],
      [
        "#.....#",
        ".......",
        ".......",
        ".......",
        ".......",
        ".......",
        "#.....#",
      ],
    ],
  };

  // The runs of one pixel kind ("#" or "+") as an SVG path of 1-pixel-high rectangles.
  function runs(rows, kind) {
    let path = "";
    rows.forEach((row, y) => {
      for (let x = 0; x < row.length;) {
        if (row[x] !== kind) { x++; continue; }
        let end = x;
        while (end < row.length && row[end] === kind) end++;
        path += `M${x} ${y}h${end - x}v1h${x - end}z`;
        x = end;
      }
    });
    return path;
  }

  // A sprite's rows as SVG: the lit pixels in full, the half-lit ones at 45 % (a mask's alpha).
  function svg(rows, name) {
    const height = rows.length;
    const width = rows[0].length;
    if (rows.some((row) => row.length !== width || /[^#.+]/.test(row))) console.error(`Pixel: sprite ${name} has uneven or unknown rows`);
    const half = runs(rows, "+");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" shape-rendering="crispEdges"><path d="${runs(rows, "#")}"/>${half ? `<path fill-opacity=".45" d="${half}"/>` : ""}</svg>`;
  }

  const strip = (frames) => frames[0].map((_, y) => frames.map((frame) => frame[y]).join(""));
  const style = document.documentElement.style;
  const set = (name, rows) => style.setProperty(`--px-${name}`, `url("data:image/svg+xml,${encodeURIComponent(svg(rows, name))}")`);
  // A quarter turn clockwise: the open disclosure's triangle points down.
  const turn = (rows) => rows[0].split("").map((_, x) => rows.map((row) => row[x]).reverse().join(""));
  for (const [name, rows] of Object.entries(SPRITES)) set(name, rows);
  set("tri-open", turn(SPRITES.tri));
  for (const [name, frames] of Object.entries(STRIPS)) set(name, strip(frames));

  const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Update's arrow turns once when Fela presses it; the blue light then stays still.
  function turnOnPress(button) {
    button.addEventListener("click", () => {
      if (button.disabled || still()) return;
      const arrow = button.querySelector(".icon");
      if (arrow) arrow.animate([{ transform: "rotate(0)" }, { transform: "rotate(360deg)" }], { duration: 640, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
    });
  }

  // Archive: a short sparkle where Fela clicked, outside the card, gone in half a second.
  function sparkle(button) {
    if (still()) return;
    const box = button.getBoundingClientRect();
    const spark = document.createElement("span");
    spark.className = "px-sparkle";
    spark.setAttribute("aria-hidden", "true");
    spark.style.left = `${Math.round(box.left + 10)}px`;
    spark.style.top = `${Math.round(box.top + box.height / 2 - 7)}px`;
    document.body.append(spark);
    spark.animate([{ maskPosition: "0 0", webkitMaskPosition: "0 0" }, { maskPosition: "-56px 0", webkitMaskPosition: "-56px 0" }],
      { duration: 440, easing: "steps(4, jump-end)", fill: "forwards" }).finished.finally(() => spark.remove());
  }

  function start() {
    const update = document.getElementById("update");
    if (update) turnOnPress(update);
    document.addEventListener("click", (event) => {
      const button = event.target instanceof Element && event.target.closest(".actions button");
      if (!button || button.disabled) return;
      const label = button.querySelector(".label");
      if (label && label.textContent === "Archive") sparkle(button);
    }, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
