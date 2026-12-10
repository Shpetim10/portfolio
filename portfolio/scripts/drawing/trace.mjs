/**
 * T09c · Build-time tracer for the Vitruvian Man, drawn in code.  `pnpm drawing`
 *
 * Micrography: every pen stroke of Leonardo's figure becomes a smooth path, and
 * a continuous line of code runs along it, its size swelling with his line
 * weight. From a distance the figure reads as a fine pen drawing; up close
 * every line is text — the source of this very script. The face, which
 * Leonardo modelled in shading rather than in lines, becomes a fine halftone of
 * glyphs.
 *
 * Reads assets-src/vitruvian/vitruvian-man.jpg and its config.json, and writes
 *  - public/assets/drawing/vitruvian-{SIZES}.{avif,webp}: the final drawing,
 *    bone on transparent, square crop (GlyphLineDrawing's still and the
 *    engine's source);
 *  - src/content/drawing/vitruvian.json: Leonardo's square, circle and navel,
 *    normalised, plus the image sources and the trace's statistics;
 *  - public/assets/lab/vitruvian-scan.webp: the cropped scan, for the lab's
 *    alignment overlay.
 *
 * Pipeline, on the crop (config.crop, in sheet pixels — everything else in the
 * config is normalised to the crop):
 *  1. Greyscale. The paper tone, stains and the lighting gradient are estimated
 *     by a max filter (which erases the thin dark strokes) and a wide blur, and
 *     divided out: darkness = (background − pixel) / background.
 *  2. Only the inside of the circle is traced, minus a band of geometryMaskPx
 *     around Leonardo's own square and circle (code redraws them), minus the
 *     `exclude` rects (handwriting and stains inside the circle). Darkness is
 *     ramped from config.inkFloor (paper) to full ink (a high percentile), and
 *     paper grain under DUST_EXTENT px is cleared. Hatching stays: it is
 *     Leonardo's shading.
 *  3. Ink above config.strokeThreshold is thinned to one-pixel centrelines
 *     (Zhang–Suen) and walked into chains, each continuing in its own
 *     direction through junctions; chains are smoothed and turned to read left
 *     to right (near-vertical ones downwards).
 *  4. Each chain takes a run of code: font size from the stroke's width (its
 *     distance transform), smaller for hatching and inside config.head; alpha
 *     from its darkness. Runs too short for a few glyphs are dropped.
 *  5. Inside config.face the chains give way to a halftone: one glyph per cell
 *     of a fine monospace grid, density and alpha from the local darkness,
 *     feathered into the hair at the ellipse's edge.
 *  6. The whole is laid out as SVG (text on paths) and rasterised in Chromium,
 *     in the site's own Martian Mono, exactly as the browser draws it; the
 *     alpha is kept and the colour set to the bone token, then encoded.
 *
 * Deterministic: the same inputs on the same machine produce identical output.
 * `--debug <dir>` also writes the soft ink (ink.png) and the layout (layout.html).
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import sharp from "sharp";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SELF = fileURLToPath(import.meta.url);
const SOURCE_DIR = resolve(ROOT, "assets-src/vitruvian");
const IMAGE = resolve(SOURCE_DIR, "vitruvian-man.jpg");
const CONFIG = resolve(SOURCE_DIR, "config.json");
const FONT = resolve(ROOT, "src/styles/fonts/martian-mono-latin-400-normal.woff2");
const TOKENS = resolve(ROOT, "src/styles/tokens.css");
const OUT = resolve(ROOT, "src/content/drawing/vitruvian.json");
const IMAGE_DIR = resolve(ROOT, "public/assets/drawing");
const IMAGE_URL = "/assets/drawing";
const SCAN_OUT = resolve(ROOT, "public/assets/lab/vitruvian-scan.webp");
/** The lab overlay only needs to cover the drawing's box on screen. */
const SCAN_SIZE = 860;
/**
 * Rendered widths (px). The desktop box is at most ~790 CSS px wide (the
 * 620 px square over Leonardo's square, 0.785 of the crop): 1600 covers it at
 * DPR 2; 900 covers phones (≤ 92vw) up to DPR 2.5.
 */
const SIZES = [900, 1600];
/** JSON budget: geometry and metadata only, so it stays tiny. */
const BUDGET = 4 * 1024;

/*
 * Sizes in px are at the crop's resolution (1720 px across the drawing, where
 * one of Leonardo's strokes is 4–5 px wide).
 */
/** Max-filter width (px) that erases a stroke from the background estimate. */
const BG_DILATE = 13;
/** Blur (σ, px) of the background estimate: smooth enough to keep stains, not strokes. */
const BG_SIGMA = 24;
/** Percentile of darkness inside the traced region taken as "full ink". */
const INK_REF_PERCENTILE = 0.995;
/** Soft-ink components spanning fewer px than this are paper grain. */
const DUST_EXTENT = 7;
/** Chain smoothing: moving average over ± this many centreline pixels. */
const SMOOTH = 3;
/** Martian Mono's advance, in em (as drawing.css's former grid and base.css). */
const ADVANCE = 0.7;
/** Font size (px) of a contour run: BASE_FONT + WIDTH_FONT × the stroke's half-width, clamped. */
const BASE_FONT = 4.6;
const WIDTH_FONT = 1.4;
const MIN_FONT = 6.2;
const MAX_FONT = 9.5;
/** A run darker than this (soft ink, 0–1) is a contour; lighter, it is hatching. */
const HATCH_DARKNESS = 0.35;
/** Alpha floors: a contour at its faintest, and a hatching stroke (shading stays behind the lines). */
const CONTOUR_ALPHA = 0.7;
const HATCH_ALPHA = 0.35;
/** Hatching runs: this much smaller than a contour of the same width. */
const HATCH_FONT = 0.85;
/** Runs inside config.head (the hair): this much smaller, so curls stay curls. */
const HEAD_FONT = 0.72;
/** Fewest glyphs a run must hold to be drawn: a contour, and a hatching stroke (isolated words read as debris). */
const MIN_GLYPHS = 3;
const MIN_HATCH_GLYPHS = 5;
/** Face halftone: font size (px), and the darkness gain from the blurred ink to glyph density. */
const FACE_FONT = 3.4;
const FACE_GAIN = 1.6;
/** Face halftone: share of the ellipse's radius over which it fades into the hair. */
const FACE_FEATHER = 0.35;
/** Runs whose middle lies this deep inside the face (normalised radius²) give way to the halftone. */
const FACE_CORE = 0.7;
/** Halftone glyphs, sparse → dense. */
const FACE_RAMP = ".':;-=+*x%#&@";

/* Image ------------------------------------------------------------------- */

/** The soft ink of the figure: 0 (paper) … 1 (full ink), N × N, row-major. */
async function loadInk(config) {
  const { left, top, size } = config.crop;
  const N = size;
  const grey = await sharp(IMAGE).extract({ left, top, width: N, height: N }).greyscale().raw().toBuffer();
  const background = await sharp(maxFilter(grey, N, BG_DILATE), { raw: { width: N, height: N, channels: 1 } })
    .blur(BG_SIGMA)
    .raw()
    .toBuffer();

  const dark = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) {
    dark[i] = Math.max(0, background[i] - grey[i]) / Math.max(1, background[i]);
  }

  // The traced region: inside the circle, clear of Leonardo's lines and the excluded rects.
  const { square, circle } = config;
  const mask = config.geometryMaskPx;
  const cx = circle.cx * N;
  const cy = circle.cy * N;
  const r = circle.r * N;
  const sx0 = square.x * N;
  const sy0 = square.y * N;
  const sx1 = sx0 + square.size * N;
  const sy1 = sy0 + square.size * N;
  const segment = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };
  const excluded = (x, y) =>
    config.exclude.some((e) => x >= e.x * N && x < (e.x + e.w) * N && y >= e.y * N && y < (e.y + e.h) * N);

  const region = new Uint8Array(N * N);
  const inside = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      if (Math.hypot(px - cx, py - cy) > r - mask) continue;
      const nearSquare = Math.min(
        segment(px, py, sx0, sy0, sx1, sy0),
        segment(px, py, sx1, sy0, sx1, sy1),
        segment(px, py, sx1, sy1, sx0, sy1),
        segment(px, py, sx0, sy1, sx0, sy0),
      );
      if (nearSquare <= mask || excluded(px, py)) continue;
      region[y * N + x] = 1;
      inside.push(dark[y * N + x]);
    }
  }

  inside.sort((a, b) => a - b);
  const full = inside[Math.floor(inside.length * INK_REF_PERCENTILE)] || 1;
  const floor = config.inkFloor;
  const soft = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) {
    if (region[i]) soft[i] = Math.max(0, Math.min(1, (dark[i] / full - floor) / (1 - floor)));
  }
  dropDust(soft, N);
  return { N, soft };
}

/** Clears paper grain: 8-connected ink components spanning fewer than DUST_EXTENT px. */
function dropDust(ink, N) {
  const seen = new Uint8Array(N * N);
  const stack = [];
  const component = [];
  for (let start = 0; start < N * N; start++) {
    if (!ink[start] || seen[start]) continue;
    component.length = 0;
    stack.push(start);
    seen[start] = 1;
    let [x0, y0, x1, y1] = [N, N, 0, 0];
    while (stack.length) {
      const i = stack.pop();
      component.push(i);
      const x = i % N;
      const y = (i / N) | 0;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
          const j = ny * N + nx;
          if (ink[j] && !seen[j]) {
            seen[j] = 1;
            stack.push(j);
          }
        }
      }
    }
    if (Math.max(x1 - x0, y1 - y0) + 1 < DUST_EXTENT) for (const i of component) ink[i] = 0;
  }
}

/**
 * Greyscale max filter over a width × width box, separable. (sharp's dilate is
 * a binary morphology op: it would turn the whole page white.)
 */
function maxFilter(pixels, N, width) {
  const half = width >> 1;
  const pass = (source, horizontal) => {
    const out = new Uint8Array(N * N);
    for (let a = 0; a < N; a++) {
      for (let b = 0; b < N; b++) {
        let max = 0;
        for (let k = Math.max(0, b - half), end = Math.min(N - 1, b + half); k <= end; k++) {
          const v = horizontal ? source[a * N + k] : source[k * N + a];
          if (v > max) max = v;
        }
        out[horizontal ? a * N + b : b * N + a] = max;
      }
    }
    return out;
  };
  return pass(pass(pixels, true), false);
}

/** Separable Gaussian blur of a w × h float image (zero outside). */
function blur(pixels, w, h, sigma) {
  const radius = Math.ceil(3 * sigma);
  const kernel = Array.from({ length: 2 * radius + 1 }, (_, i) =>
    Math.exp(-((i - radius) ** 2) / (2 * sigma * sigma)),
  );
  const total = kernel.reduce((a, b) => a + b, 0);
  const k = kernel.map((v) => v / total);
  const pass = (source, horizontal) => {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let t = -radius; t <= radius; t++) {
          const sx = horizontal ? x + t : x;
          const sy = horizontal ? y : y + t;
          if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
          sum += source[sy * w + sx] * k[t + radius];
        }
        out[y * w + x] = sum;
      }
    }
    return out;
  };
  return pass(pass(pixels, true), false);
}

/* Strokes ----------------------------------------------------------------- */

/**
 * The centreline of every stroke, one pixel wide: the ink, closed by one pixel
 * (so a stroke Leonardo drew twice, a hair apart, becomes one line) and thinned
 * by Zhang–Suen.
 */
function centrelines(ink, N) {
  const on = new Uint8Array(N * N);
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++)
        for (let dx = -1; dx <= 1 && !hit; dx++) hit = ink[(y + dy) * N + x + dx] > 0;
      on[y * N + x] = hit ? 1 : 0;
    }
  }
  // Zhang–Suen: P2…P9 clockwise from north.
  const OFFSETS = [-N, -N + 1, 1, N + 1, N, N - 1, -1, -N - 1];
  const doomed = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const pass of [0, 1]) {
      doomed.length = 0;
      for (let y = 1; y < N - 1; y++) {
        for (let x = 1; x < N - 1; x++) {
          const i = y * N + x;
          if (!on[i]) continue;
          const p = OFFSETS.map((o) => on[i + o]);
          const neighbours = p.reduce((a, b) => a + b, 0);
          if (neighbours < 2 || neighbours > 6) continue;
          let transitions = 0;
          for (let k = 0; k < 8; k++) if (!p[k] && p[(k + 1) % 8]) transitions++;
          if (transitions !== 1) continue;
          const [n, , e, , s, , w] = p;
          if (pass === 0 ? n * e * s || e * s * w : n * e * w || n * s * w) continue;
          doomed.push(i);
        }
      }
      for (const i of doomed) on[i] = 0;
      if (doomed.length) changed = true;
    }
  }
  return on;
}

/** Chamfer distance (px) from every ink pixel to the nearest paper: a stroke's half-width at its centreline. */
function halfWidths(ink, N) {
  const dist = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) dist[i] = ink[i] ? Infinity : 0;
  const D = Math.SQRT2;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      if (!dist[i]) continue;
      let d = dist[i];
      if (x) d = Math.min(d, dist[i - 1] + 1);
      if (y) d = Math.min(d, dist[i - N] + 1);
      if (x && y) d = Math.min(d, dist[i - N - 1] + D);
      if (y && x < N - 1) d = Math.min(d, dist[i - N + 1] + D);
      dist[i] = d;
    }
  }
  for (let y = N - 1; y >= 0; y--) {
    for (let x = N - 1; x >= 0; x--) {
      const i = y * N + x;
      if (!dist[i]) continue;
      let d = dist[i];
      if (x < N - 1) d = Math.min(d, dist[i + 1] + 1);
      if (y < N - 1) d = Math.min(d, dist[i + N] + 1);
      if (x < N - 1 && y < N - 1) d = Math.min(d, dist[i + N + 1] + D);
      if (y < N - 1 && x) d = Math.min(d, dist[i + N - 1] + D);
      dist[i] = d;
    }
  }
  return dist;
}

const NEIGHBOURS = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

/**
 * The centrelines walked into chains of pixels, in scan order (deterministic).
 * A walk takes the unvisited neighbour that turns least from its recent
 * heading, so a stroke runs straight on through a junction and the branch
 * becomes a chain of its own. Walks start at the ends of strokes first; what
 * is left (closed loops, the middles of strokes cut by a junction) is walked
 * both ways from its first pixel and joined.
 */
function traceChains(line, N) {
  const on = (x, y) => x >= 0 && y >= 0 && x < N && y < N && line[y * N + x] === 1;
  const seen = new Uint8Array(N * N);
  const degree = (x, y) => NEIGHBOURS.reduce((n, [dx, dy]) => n + (on(x + dx, y + dy) ? 1 : 0), 0);
  const walk = (sx, sy) => {
    const points = [[sx, sy]];
    seen[sy * N + sx] = 1;
    let [x, y, hx, hy] = [sx, sy, 0, 0];
    for (;;) {
      let best = null;
      let bestScore = -Infinity;
      for (const [dx, dy] of NEIGHBOURS) {
        const nx = x + dx;
        const ny = y + dy;
        if (!on(nx, ny) || seen[ny * N + nx]) continue;
        const step = Math.hypot(dx, dy);
        // Straight on scores 1, a right angle 0; diagonal steps lose ties to straight ones.
        const turn = hx || hy ? (dx * hx + dy * hy) / (step * Math.hypot(hx, hy)) : 0;
        const score = turn - (step > 1 ? 0.05 : 0);
        if (score > bestScore) [best, bestScore] = [[nx, ny], score];
      }
      // Never double back: a sharp reversal ends the chain.
      if (!best || bestScore < -0.2) break;
      [x, y] = best;
      seen[y * N + x] = 1;
      points.push(best);
      // Heading over the last few steps, so one stair-step of the centreline does not steer it.
      const back = points[Math.max(0, points.length - 5)];
      hx = x - back[0];
      hy = y - back[1];
    }
    return points;
  };

  const chains = [];
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++)
      if (on(x, y) && !seen[y * N + x] && degree(x, y) === 1) chains.push(walk(x, y));
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (!on(x, y) || seen[y * N + x]) continue;
      const forward = walk(x, y);
      seen[y * N + x] = 0;
      const backward = walk(x, y);
      chains.push([...backward.reverse(), ...forward.slice(1)]);
    }
  }
  return chains;
}

const lengthOf = (points) =>
  points.reduce(
    (sum, [x, y], i) => (i ? sum + Math.hypot(x - points[i - 1][0], y - points[i - 1][1]) : 0),
    0,
  );

/** Moving average over ± SMOOTH points: the centreline's pixel stairs become a pen line. */
function smooth(points) {
  return points.map((_, i) => {
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let j = Math.max(0, i - SMOOTH), end = Math.min(points.length - 1, i + SMOOTH); j <= end; j++) {
      sx += points[j][0];
      sy += points[j][1];
      n++;
    }
    return [sx / n, sy / n];
  });
}

/** Normalised radius² of (x, y) in an ellipse given normalised to the crop: < 1 inside. */
const ellipse = (e, N, x, y) => ((x / N - e.cx) / e.rx) ** 2 + ((y / N - e.cy) / e.ry) ** 2;

/* Code -------------------------------------------------------------------- */

/**
 * This script's own source, comments stripped, whitespace collapsed and shown
 * as "·" (an editor's visible whitespace): the text the figure is written in.
 * A space would leave a hole in the pen line; the dot keeps every stroke
 * continuous and still reads as code.
 */
async function codeStream() {
  const source = await readFile(SELF, "utf8");
  return `${source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim()} `.replace(/ /g, "·");
}

/* Layout ------------------------------------------------------------------ */

/**
 * Runs of code along the strokes, and the face's halftone cells, in the
 * crop's pixel space. Each run: its path, font size, alpha and text.
 */
function layOut({ N, soft }, config, code) {
  const ink = new Uint8Array(N * N);
  for (let i = 0; i < N * N; i++) ink[i] = soft[i] > config.strokeThreshold ? 1 : 0;
  const widths = halfWidths(ink, N);
  const chains = traceChains(centrelines(ink, N), N);

  const runs = [];
  const dropped = [];
  let cursor = 0;
  for (const chain of chains) {
    let points = smooth(chain);
    const length = lengthOf(points);
    const [mx, my] = points[points.length >> 1];
    if (ellipse(config.face, N, mx, my) < FACE_CORE) continue;

    let weight = 0;
    let darkness = 0;
    for (const [x, y] of chain) {
      weight += widths[y * N + x];
      darkness += soft[y * N + x];
    }
    weight /= chain.length;
    darkness /= chain.length;
    const hatch = darkness < HATCH_DARKNESS;
    let font = Math.max(MIN_FONT, Math.min(MAX_FONT, BASE_FONT + WIDTH_FONT * weight));
    if (hatch) font *= HATCH_FONT;
    if (ellipse(config.head, N, mx, my) <= 1) font *= HEAD_FONT;
    const glyphs = Math.floor(length / (font * ADVANCE));
    if (glyphs < (hatch ? MIN_HATCH_GLYPHS : MIN_GLYPHS)) {
      dropped.push(points);
      continue;
    }

    // Read left to right; a near-vertical run reads downwards.
    const dx = points[points.length - 1][0] - points[0][0];
    const dy = points[points.length - 1][1] - points[0][1];
    if (Math.abs(dx) > Math.abs(dy) * 0.3 ? dx < 0 : dy < 0) points = points.reverse();

    const at = cursor % code.length;
    let text = code.slice(at, at + glyphs);
    if (text.length < glyphs) text += code.slice(0, glyphs - text.length);
    cursor += glyphs;
    runs.push({
      points,
      font,
      alpha: hatch ? HATCH_ALPHA + darkness * 0.6 : Math.min(1, CONTOUR_ALPHA + darkness * 0.5),
      text,
    });
  }

  // The face: a halftone of the blurred ink on a monospace grid, feathered into the hair.
  const tone = blur(soft, N, N, 0.8);
  const { face } = config;
  const advance = FACE_FONT * ADVANCE;
  const line = advance / CELL;
  const cells = [];
  for (let y = (face.cy - face.ry) * N; y < (face.cy + face.ry) * N; y += line) {
    for (let x = (face.cx - face.rx) * N; x < (face.cx + face.rx) * N; x += advance) {
      const e = ellipse(face, N, x + advance / 2, y + line / 2);
      if (e >= 1) continue;
      let sum = 0;
      let n = 0;
      for (let py = Math.floor(y); py < y + line; py++) {
        for (let px = Math.floor(x); px < x + advance; px++) {
          sum += tone[py * N + px];
          n++;
        }
      }
      const feather = Math.min(1, (1 - Math.sqrt(e)) / FACE_FEATHER);
      const density = Math.min(1, (sum / n) * FACE_GAIN) * feather;
      if (density < 0.08) continue;
      cells.push({
        x,
        y: y + line * 0.78,
        glyph: FACE_RAMP[Math.min(FACE_RAMP.length - 1, Math.floor(density * FACE_RAMP.length))],
        alpha: 0.3 + 0.7 * density,
      });
    }
  }
  return { runs, cells, dropped };
}

/** Monospace cell width / height of the face halftone (the site's glyph grids use the same). */
const CELL = 0.6;

const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The layout as an SVG document over the crop (viewBox N × N), white glyphs: only their alpha is kept. */
function svgOf({ runs, cells }, N, font, width) {
  const body = [];
  runs.forEach((run, k) => {
    const d = `M${run.points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}`;
    // dy centres the glyphs' x-height on the stroke rather than sitting them on it.
    body.push(
      `<path id="r${k}" d="${d}"/>` +
        `<text font-size="${run.font.toFixed(2)}" fill-opacity="${run.alpha.toFixed(3)}" dy="${(run.font * 0.36).toFixed(2)}">` +
        `<textPath href="#r${k}">${escape(run.text)}</textPath></text>`,
    );
  });
  for (const cell of cells) {
    body.push(
      `<text x="${cell.x.toFixed(1)}" y="${cell.y.toFixed(1)}" font-size="${FACE_FONT}" fill-opacity="${cell.alpha.toFixed(3)}">${escape(cell.glyph)}</text>`,
    );
  }
  return (
    `<!doctype html><meta charset="utf-8"><style>` +
    `@font-face{font-family:M;src:url(data:font/woff2;base64,${font})}` +
    `html,body{margin:0;background:transparent}` +
    `svg{display:block;width:${width}px;height:${width}px}` +
    `path{fill:none}text{font-family:M;fill:#fff;font-variant-ligatures:none;font-feature-settings:"liga" 0,"calt" 0;text-rendering:geometricPrecision}` +
    `</style><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${N} ${N}">${body.join("")}</svg>`
  );
}

/** The bone token's RGB, read from tokens.css so the image never drifts from the palette. */
async function bone() {
  const css = await readFile(TOKENS, "utf8");
  const hex = css.match(/--color-bone:\s*#([0-9a-f]{6})/i)?.[1];
  if (!hex) throw new Error("[drawing] --color-bone not found in tokens.css");
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

/** Rasterises the layout at each width in Chromium; returns each width's alpha channel. */
async function rasterise(layout, N) {
  const font = (await readFile(FONT)).toString("base64");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    const alphas = new Map();
    for (const width of SIZES) {
      await page.setViewportSize({ width, height: width });
      await page.setContent(svgOf(layout, N, font, width));
      await page.evaluate(() => document.fonts.load("16px M"));
      const png = await page.locator("svg").screenshot({ omitBackground: true });
      alphas.set(width, await sharp(png).extractChannel("alpha").raw().toBuffer());
    }
    return alphas;
  } finally {
    await browser.close();
  }
}

/* Main -------------------------------------------------------------------- */

async function main() {
  const config = JSON.parse(await readFile(CONFIG, "utf8"));
  const traced = await loadInk(config);
  const layout = layOut(traced, config, await codeStream());
  const { N } = traced;

  const debug = process.argv.indexOf("--debug");
  if (debug > 0) {
    const dir = resolve(process.argv[debug + 1]);
    await mkdir(dir, { recursive: true });
    const pixels = Buffer.from(traced.soft.map((v) => 255 - Math.round(v * 255)));
    await sharp(pixels, { raw: { width: N, height: N, channels: 1 } })
      .png()
      .toFile(resolve(dir, "ink.png"));
    const font = (await readFile(FONT)).toString("base64");
    await writeFile(resolve(dir, "layout.html"), svgOf(layout, N, font, 900));
    const polyline = (points, colour) =>
      `<polyline fill="none" stroke="${colour}" stroke-width="2" points="${points.map((p) => p.map((v) => v.toFixed(1)).join(",")).join(" ")}"/>`;
    await writeFile(
      resolve(dir, "chains.html"),
      `<body style="margin:0;background:#000"><svg viewBox="0 0 ${N} ${N}" style="width:1400px">` +
        layout.runs.map((run) => polyline(run.points, "#fff")).join("") +
        layout.dropped.map((points) => polyline(points, "#f33")).join("") +
        "</svg>",
    );
  }

  const { left, top, size } = config.crop;
  await mkdir(dirname(SCAN_OUT), { recursive: true });
  await sharp(IMAGE)
    .extract({ left, top, width: size, height: size })
    .resize(SCAN_SIZE)
    .webp({ quality: 65 })
    .toFile(SCAN_OUT);

  // Bone where there is ink, everywhere: the colour channels are flat, so only the alpha costs bytes.
  const [r, g, b] = await bone();
  const alphas = await rasterise(layout, N);
  await mkdir(IMAGE_DIR, { recursive: true });
  const sources = { avif: [], webp: [] };
  const weights = [];
  for (const width of SIZES) {
    const image = sharp({
      create: { width, height: width, channels: 3, background: { r, g, b } },
    }).joinChannel(alphas.get(width), { raw: { width, height: width, channels: 1 } });
    const raw = await image.raw().toBuffer();
    const pixels = () => sharp(raw, { raw: { width, height: width, channels: 4 } });
    for (const [format, encode] of [
      ["avif", (s) => s.avif({ quality: 62, effort: 7 })],
      ["webp", (s) => s.webp({ quality: 90, alphaQuality: 100, effort: 6 })],
    ]) {
      const name = `vitruvian-${width}.${format}`;
      const bytes = await encode(pixels()).toBuffer();
      await writeFile(resolve(IMAGE_DIR, name), bytes);
      sources[format].push({ src: `${IMAGE_URL}/${name}`, width });
      weights.push(`${name} ${(bytes.length / 1024).toFixed(0)} KB`);
    }
  }

  const glyphs = layout.runs.reduce((sum, run) => sum + run.text.length, 0);
  const data = {
    version: 2,
    source: "vitruvian-man.jpg",
    geometry: { square: config.square, circle: config.circle, navel: config.navel },
    image: { width: Math.max(...SIZES), height: Math.max(...SIZES), sources },
    stats: { strokes: layout.runs.length, glyphs, halftone: layout.cells.length },
  };
  const json = `${JSON.stringify(data)}\n`;
  const bytes = Buffer.byteLength(json);
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, json);

  console.log(
    `[drawing] ${layout.runs.length} strokes, ${glyphs} glyphs of code, ${layout.cells.length} halftone cells\n` +
      `[drawing] ${weights.join(", ")}\n` +
      `[drawing] vitruvian.json ${(bytes / 1024).toFixed(1)} KB (budget ${BUDGET / 1024} KB)`,
  );
  if (bytes > BUDGET) {
    console.error(`[drawing] over budget by ${bytes - BUDGET} bytes`);
    process.exitCode = 1;
  }
}

await main();
