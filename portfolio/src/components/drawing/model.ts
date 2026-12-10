/*
 * T09c · The Vitruvian Man, drawn in code — the data the build-time tracer
 * (scripts/drawing/trace.mjs) writes to src/content/drawing/vitruvian.json and
 * GlyphLineDrawing reads: Leonardo's construction, normalised, and the
 * finished micrography as images.
 */

/** Leonardo's construction, normalised to the traced image (0–1, origin top-left). */
export type DrawingGeometry = {
  square: { x: number; y: number; size: number };
  circle: { cx: number; cy: number; r: number };
  navel: { x: number; y: number };
};

/** One rendered width of the figure. */
export type DrawingSource = { src: string; width: number };

export type DrawingData = {
  version: 2;
  source: string;
  geometry: DrawingGeometry;
  /** The figure, bone on transparent over the square crop, at each rendered width. */
  image: { width: number; height: number; sources: { avif: DrawingSource[]; webp: DrawingSource[] } };
  /** What the trace laid out: runs of code along strokes, their glyphs, the face's halftone cells. */
  stats: { strokes: number; glyphs: number; halftone: number };
};

export type DrawingPoint = { x: number; y: number };

/** Annotation targets on Leonardo's construction (GlyphLineDrawing reports them in container pixels). */
export type DrawingAnchors = {
  squareTopRight: DrawingPoint;
  squareTopCenter: DrawingPoint;
  /** The circle's lower-left point, 45° below its horizontal diameter. */
  circleBottomLeft: DrawingPoint;
  circleBottomCenter: DrawingPoint;
  navel: DrawingPoint;
};

/**
 * The anchors, normalised (0–1 of the drawing's box). Shared by onLayout and
 * by server-rendered annotations, which place them as percentages of the box.
 */
export function anchorsOf({ square, circle, navel }: DrawingGeometry): DrawingAnchors {
  const diagonal = circle.r * Math.SQRT1_2;
  return {
    squareTopRight: { x: square.x + square.size, y: square.y },
    squareTopCenter: { x: square.x + square.size / 2, y: square.y },
    circleBottomLeft: { x: circle.cx - diagonal, y: circle.cy + diagonal },
    circleBottomCenter: { x: circle.cx, y: circle.cy + circle.r },
    navel: { x: navel.x, y: navel.y },
  };
}
