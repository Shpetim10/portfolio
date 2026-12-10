"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { cx } from "@/components/ui/cx";
import { useDeviceTier } from "@/motion/hooks/useDeviceTier";
import { useReducedMotion } from "@/motion/hooks/useReducedMotion";
import type { DrawingEngine, DrawingStats } from "./engine";
import {
  anchorsOf,
  type DrawingAnchors,
  type DrawingData,
  type DrawingGeometry,
  type DrawingPoint,
  type DrawingSource,
} from "./model";

export type { DrawingAnchors };

export type GlyphLineDrawingProps = {
  data: DrawingData;
  /** 0 → 1: blank sheet → square → circle → figure → navel. The parent owns scrolling. */
  progress: number;
  /** The box's rendered width, for the image's srcset (the `sizes` attribute). */
  sizes?: string;
  /** Anchor points for the parent's annotations; reported on mount and on every resize. */
  onLayout?: (anchors: DrawingAnchors) => void;
  className?: string;
  /** Forces the static final state (the lab's toggle). Can never switch motion on against the OS setting. */
  reducedMotion?: boolean;
  /** Lab instrumentation, called once per rendered frame. */
  onFrame?: (stats: DrawingStats) => void;
};

/* The drawing sequence (T09c): each part's share of progress. */
const SQUARE = [0, 0.3] as const;
const CIRCLE = [0.25, 0.55] as const;
const NAVEL = [0.95, 1] as const;

/** The bridge's box: the desktop plate (Leonardo's square / its share), else nearly the viewport. */
const SIZES = "(width >= 64rem) min(82vh, 790px), 92vw";

const srcSet = (sources: DrawingSource[]) => sources.map(({ src, width }) => `${src} ${width}w`).join(", ");

const span = (progress: number, [from, to]: readonly [number, number]) =>
  Math.min(1, Math.max(0, (progress - from) / (to - from)));

/**
 * Leonardo's construction as SVG paths, scaled by (sx, sy): the square from its
 * bottom-left corner, clockwise; each half of the circle from its bottom point
 * up to the top (right half, left half).
 */
function pathsOf({ square, circle }: DrawingGeometry, sx: number, sy: number) {
  const { x, y, size } = square;
  const { cx, cy, r } = circle;
  const bottom = `M${cx * sx} ${(cy + r) * sy}A${r * sx} ${r * sy} 0 0`;
  const top = `${cx * sx} ${(cy - r) * sy}`;
  return {
    square: `M${x * sx} ${(y + size) * sy}V${y * sy}H${(x + size) * sx}V${(y + size) * sy}Z`,
    right: `${bottom} 0 ${top}`,
    left: `${bottom} 1 ${top}`,
  };
}

/**
 * T09c · Leonardo's Vitruvian Man, drawn in code: the square and circle as
 * exact vector hairlines, the figure as micrography — every pen stroke a line
 * of code running along it, the face a fine halftone of glyphs (rendered at
 * build by scripts/drawing/trace.mjs) — all driven by one `progress` value.
 *
 * Server-renders the FINAL state (the no-JS and reduced-motion state): the SVG
 * fully drawn and the finished figure as a lazy <picture>. On the client a
 * canvas over the identical box takes over, drawing that same image as it
 * forms from the navel outward; the picture stays in place, hidden, so the
 * swap cannot shift layout. Decorative: every layer is aria-hidden and the
 * parent supplies the figcaption.
 *
 * The box is square, as the traced crop is, and the geometry lives in its
 * normalised space (viewBox 0 0 1 1), so the hairlines and the figure can
 * never drift apart.
 */
export function GlyphLineDrawing({
  data,
  progress,
  sizes = SIZES,
  onLayout,
  className,
  reducedMotion,
  onFrame,
}: GlyphLineDrawingProps) {
  const reduced = useReducedMotion() || reducedMotion === true;
  const tier = useDeviceTier();
  const lowTier = tier === "low";
  const { circle, navel } = data.geometry;
  const { image } = data;

  const rootRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<DrawingEngine | null>(null);
  const progressRef = useRef(progress);
  const onFrameRef = useRef(onFrame);
  const onLayoutRef = useRef(onLayout);

  // Which engine has painted; the canvas only shows once it matches the current one.
  const engineKey = `engine:${lowTier}`;
  const [liveKey, setLiveKey] = useState<string | null>(null);
  /** The box in CSS px, once measured. */
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const live = !reduced && liveKey === engineKey;
  // Scrubbed only once the canvas has taken over; until then every layer shows the final state together.
  const p = live ? progress : 1;

  useEffect(() => {
    progressRef.current = progress;
    engineRef.current?.setProgress(progress);
  }, [progress]);

  useEffect(() => {
    onFrameRef.current = onFrame;
    onLayoutRef.current = onLayout;
  }, [onFrame, onLayout]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const anchors = anchorsOf(data.geometry);
    const observer = new ResizeObserver(() => {
      const { width, height } = root.getBoundingClientRect();
      setBox((prev) => (prev?.width === width && prev.height === height ? prev : { width, height }));
      const toPx = ({ x, y }: DrawingPoint) => ({ x: x * width, y: y * height });
      onLayoutRef.current?.({
        squareTopRight: toPx(anchors.squareTopRight),
        squareTopCenter: toPx(anchors.squareTopCenter),
        circleBottomLeft: toPx(anchors.circleBottomLeft),
        circleBottomCenter: toPx(anchors.circleBottomCenter),
        navel: toPx(anchors.navel),
      });
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [data.geometry]);

  useEffect(() => {
    // Tier unknown until the client has measured: hold the still until then.
    if (reduced || tier === null) return;
    const root = rootRef.current;
    const still = imageRef.current;
    const canvas = canvasRef.current;
    if (!root || !still || !canvas) return;

    // The engine is its own chunk: nothing about it is needed before the first paint.
    let engine: DrawingEngine | null = null;
    let cancelled = false;
    import("./engine").then(({ DrawingEngine }) => {
      if (cancelled) return;
      const { circle, navel } = data.geometry;
      engine = new DrawingEngine({
        root,
        canvas,
        image: still,
        navel,
        // All ink lies inside Leonardo's circle: its far edge, seen from the navel.
        reach: circle.r + Math.hypot(navel.x - circle.cx, navel.y - circle.cy),
        lowTier,
        progress: progressRef.current,
        onReady: () => setLiveKey(engineKey),
        onFrame: (stats) => onFrameRef.current?.(stats),
      });
      engineRef.current = engine;
    });
    return () => {
      cancelled = true;
      engine?.destroy();
      engineRef.current = null;
    };
  }, [data, lowTier, reduced, tier, engineKey]);

  const { cx: ccx, cy: ccy, r } = circle;
  /*
   * Until the box is measured (server, hydration), the hairlines are drawn in
   * normalised units with a non-scaling stroke: solid, the final state. Once
   * measured they are drawn in CSS px, where a 1-unit stroke is 1px and
   * pathLength="1" dashes work — Chrome measures dashes of a non-scaling
   * stroke in screen px and ignores pathLength, so the two can't be combined.
   */
  const scale = box ?? { width: 1, height: 1 };
  const paths = pathsOf(data.geometry, scale.width, scale.height);
  const stroke = (draw: number) =>
    box
      ? { pathLength: 1, strokeDasharray: "1 1", strokeDashoffset: draw }
      : { vectorEffect: "non-scaling-stroke" as const };
  const squareStroke = stroke(1 - span(p, SQUARE));
  const circleStroke = stroke(1 - span(p, CIRCLE));

  return (
    <div
      ref={rootRef}
      className={cx("drawing", className)}
      data-live={live || undefined}
      data-orbit={(live && p >= CIRCLE[1]) || undefined}
      style={
        {
          "--drawing-cx": ccx,
          "--drawing-cy": ccy,
          "--drawing-r": r,
        } as CSSProperties
      }
    >
      <svg
        aria-hidden="true"
        className="drawing__geometry"
        viewBox={`0 0 ${scale.width} ${scale.height}`}
        preserveAspectRatio="none"
      >
        {/* One continuous line from the bottom-left corner, clockwise. */}
        <path d={paths.square} {...squareStroke} />
        {/* From the bottom point, both halves at once, meeting at the top. */}
        <path d={paths.right} {...circleStroke} />
        <path d={paths.left} {...circleStroke} />
      </svg>
      <picture className="drawing__still">
        <source type="image/avif" srcSet={srcSet(image.sources.avif)} sizes={sizes} />
        {/* Pre-optimised at build (AVIF + WebP); next/image needs a server. Decorative: alt="". */}
        <img
          ref={imageRef}
          src={image.sources.webp.at(-1)?.src}
          srcSet={srcSet(image.sources.webp)}
          sizes={sizes}
          width={image.width}
          height={image.height}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
          className="drawing__image"
        />
      </picture>
      {!reduced && <canvas ref={canvasRef} aria-hidden="true" className="drawing__canvas" />}
      {!reduced && (
        <span aria-hidden="true" className="drawing__orbit">
          <span className="drawing__arm">
            <span className="drawing__compass" />
          </span>
        </span>
      )}
      <span
        aria-hidden="true"
        className="drawing__navel"
        style={{ left: `${navel.x * 100}%`, top: `${navel.y * 100}%`, opacity: span(p, NAVEL) }}
      />
    </div>
  );
}
