"use client";

import { gsap } from "@/motion/gsap";
import { frontNoise } from "@/motion/noise";

/*
 * T09c · The canvas side of GlyphLineDrawing. Plain TypeScript, no React: the
 * component owns one engine and feeds it progress.
 *
 * The figure is one finished image (micrography, rendered at build by
 * scripts/drawing/trace.mjs): the very <img> the component server-renders.
 * The engine reveals it from the navel outward. The formation rule is the
 * glyph figures' own — a point appears once figure progress f passes
 * t = order × 0.85 + noise × 0.15, order being its distance from the navel —
 * solved per angle into a front radius, R(θ) = reach × (f − 0.15 n(θ)) / 0.85.
 * Each frame clips the image to that ragged disc, then adds a soft bright band
 * just inside the front: ink touching paper.
 *
 * A frame is a handful of drawImage calls, and only when progress has moved.
 * The loop runs on the GSAP ticker (the site's single RAF), capped at 30 fps
 * (20 on low tier), and is detached entirely when off-screen. While it runs,
 * the root carries data-running, which also runs the CSS compass orbit.
 */

/** The figure's share of the progress range (T09c). */
const FIGURE_FROM = 0.45;
const FIGURE_TO = 0.95;
/** The formation rule: t = order × ORDER + noise × (1 − ORDER). */
const ORDER = 0.85;
/** Vertices of the front: smooth at any size, cheap to clip. */
const SEGMENTS = 144;
/** Bumps of the ragged front around the circle (the noise's scale on it). */
const RAGGEDNESS = 3.2;
/**
 * The bright front, inside the edge: bands as shares of the reach, and the
 * alpha each adds ("lighter"), so the brightness falls off behind the front.
 */
const BANDS = [
  { width: 0.012, alpha: 0.5 },
  { width: 0.03, alpha: 0.3 },
  { width: 0.06, alpha: 0.15 },
] as const;
const DPR_MAX = 2;

export type DrawingStats = {
  /** Main-thread ms spent on the frame (0 when nothing moved). */
  ms: number;
  /** Figure progress drawn: 0 blank, 1 complete. */
  front: number;
};

export type EngineOptions = {
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  /** The server-rendered still: decoded, then drawn, never fetched twice. */
  image: HTMLImageElement;
  /** The navel and the ink's reach from it, normalised to the box. */
  navel: { x: number; y: number };
  reach: number;
  progress: number;
  lowTier: boolean;
  onReady: () => void;
  onFrame?: (stats: DrawingStats) => void;
};

/** Figure progress (0–1) within the whole sequence. */
const figureProgress = (progress: number) =>
  Math.min(1, Math.max(0, (progress - FIGURE_FROM) / (FIGURE_TO - FIGURE_FROM)));

/** The front's noise per vertex, 0–1: fixed, so a scrub back and forth retraces its steps. */
const NOISE = Float32Array.from({ length: SEGMENTS }, (_, k) => {
  const angle = (k / SEGMENTS) * 2 * Math.PI;
  return frontNoise(RAGGEDNESS * Math.cos(angle) + 10, RAGGEDNESS * Math.sin(angle) + 10, 14);
});

export class DrawingEngine {
  private readonly options: EngineOptions;
  private readonly frameMs: number;

  private ctx: CanvasRenderingContext2D | null = null;
  private width = 0;
  private height = 0;

  private progress: number;
  /** The figure progress last drawn; NaN forces a redraw. */
  private drawn = Number.NaN;
  private visible = false;
  private ready = false;
  private destroyed = false;
  private running = false;
  private last = 0;

  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;

  constructor(options: EngineOptions) {
    this.options = options;
    this.frameMs = 1000 / (options.lowTier ? 20 : 30);
    this.progress = clamp01(options.progress);
    void this.start();
  }

  /* Public API ------------------------------------------------------------- */

  setProgress(progress: number) {
    this.progress = clamp01(progress);
    // Off-screen, nothing draws; the next visible frame jumps straight to it.
  }

  destroy() {
    this.destroyed = true;
    this.stop();
    this.resizeObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.ctx?.clearRect(0, 0, this.options.canvas.width, this.options.canvas.height);
  }

  /* Setup ------------------------------------------------------------------ */

  private async start() {
    const { image, canvas, root } = this.options;
    // A lazy image starts loading once it nears the viewport; decode() waits for it.
    image.loading = "eager";
    await image.decode().catch(() => undefined);
    if (this.destroyed || !image.naturalWidth) return;

    this.ctx = canvas.getContext("2d");
    if (!this.ctx) return;
    this.layout();
    this.draw();
    this.ready = true;
    this.options.onReady();

    this.resizeObserver = new ResizeObserver(() => {
      this.layout();
      this.draw();
    });
    this.resizeObserver.observe(root);
    this.intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        this.visible = entry.isIntersecting;
        this.updateLoop();
      },
      { rootMargin: "10% 0px" },
    );
    this.intersectionObserver.observe(root);
  }

  /** The canvas's bitmap, from the box it covers (the image's). */
  private layout() {
    const { canvas, root } = this.options;
    const box = root.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const dpr = Math.min(DPR_MAX, window.devicePixelRatio || 1);
    this.width = canvas.width = Math.round(box.width * dpr);
    this.height = canvas.height = Math.round(box.height * dpr);
    this.drawn = Number.NaN;
  }

  /* Loop ------------------------------------------------------------------- */

  private updateLoop() {
    const run = this.ready && this.visible && !this.destroyed;
    if (run === this.running) return;
    if (run) {
      this.last = performance.now();
      gsap.ticker.add(this.tick);
      this.options.root.dataset.running = "";
    } else {
      this.stop();
    }
    this.running = run;
  }

  private stop() {
    gsap.ticker.remove(this.tick);
    delete this.options.root.dataset.running;
    this.running = false;
  }

  private tick = () => {
    const now = performance.now();
    // 1 ms slack so a 60 Hz ticker reliably lands every second frame.
    if (now - this.last < this.frameMs - 1) return;
    this.last = now;
    const drew = this.draw();
    this.options.onFrame?.({ ms: drew ? performance.now() - now : 0, front: this.drawn });
  };

  /* Drawing ---------------------------------------------------------------- */

  /** Draws the figure at the current progress; false when it was already drawn. */
  private draw(): boolean {
    const ctx = this.ctx;
    const f = figureProgress(this.progress);
    if (!ctx || !this.width || f === this.drawn) return false;
    this.drawn = f;

    const { image } = this.options;
    const { width: w, height: h } = this;
    ctx.clearRect(0, 0, w, h);
    if (f <= 0) return true;
    ctx.imageSmoothingQuality = "high";
    if (f >= 1) {
      ctx.drawImage(image, 0, 0, w, h);
      return true;
    }

    const front = this.front(f, 0);
    ctx.save();
    ctx.clip(front);
    ctx.drawImage(image, 0, 0, w, h);
    ctx.restore();

    // The bright front: the same ink, added again in bands that thin out behind the edge.
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const band of BANDS) {
      const ring = this.front(f, 0);
      ring.addPath(this.front(f, band.width, true));
      ctx.save();
      ctx.clip(ring, "evenodd");
      ctx.globalAlpha = band.alpha;
      ctx.drawImage(image, 0, 0, w, h);
      ctx.restore();
    }
    ctx.restore();
    return true;
  }

  /**
   * The front at figure progress f, pulled `inset` (a share of the reach)
   * towards the navel: a closed polygon in canvas px, reversed for the inner
   * edge of a ring.
   */
  private front(f: number, inset: number, reversed = false): Path2D {
    const { navel, reach } = this.options;
    const scale = Math.min(this.width, this.height);
    const cx = navel.x * this.width;
    const cy = navel.y * this.height;
    const path = new Path2D();
    for (let i = 0; i <= SEGMENTS; i++) {
      const k = (reversed ? SEGMENTS - i : i) % SEGMENTS;
      const angle = (k / SEGMENTS) * 2 * Math.PI;
      const order = (f - (1 - ORDER) * NOISE[k]) / ORDER - inset;
      const r = Math.max(0, order) * reach * scale;
      const x = cx + r * Math.cos(angle);
      const y = cy + r * Math.sin(angle);
      if (i === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    path.closePath();
    return path;
  }
}

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
