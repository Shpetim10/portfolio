"use client";

import { useEffect, useRef, useState } from "react";
import { GlyphLineDrawing } from "@/components/drawing/GlyphLineDrawing";
import type { DrawingData } from "@/components/drawing/model";
import vitruvian from "@/content/drawing/vitruvian.json";
import { useProportionProgress } from "./ProportionStage";

/* The traced data (geometry and image sources, < 1 KB) is imported into this client chunk
   rather than passed down as a prop, which would print it into the page's HTML a second time. */
const data = vitruvian as DrawingData;

/** How far ahead of the viewport the drawing wakes: a full screen, so it is live before p leaves 0. */
const WAKE_MARGIN = "100% 0px";

/**
 * The Vitruvian Man, driven by the bridge's progress. Only this leaf re-renders
 * as the band scrolls. The browser picks the figure's rendered width from the
 * image's srcset.
 *
 * The band sits far down the page, so the drawing stays in its server-rendered
 * final state (held static, its image lazy) until the band comes within a
 * screen of the viewport: neither the engine chunk nor the image competes with
 * the page's first load. The canvas takes over the still's exact box, so
 * waking shifts nothing.
 */
export function ProportionDrawing() {
  const ref = useRef<HTMLDivElement>(null);
  const progress = useProportionProgress();
  const [awake, setAwake] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element || awake) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setAwake(true);
      },
      { rootMargin: WAKE_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [awake]);

  return (
    <div ref={ref}>
      <GlyphLineDrawing data={data} progress={progress} reducedMotion={!awake} />
    </div>
  );
}
