/**
 * Overlay layers for the live view. Each returns data in the viewport's own
 * coordinates (or as a grid over it), and the viewer draws it over the frame.
 *
 * heatmap - the attention model attention_analysis uses (20% visual saliency,
 *           80% DOM semantics weighted by the persona), on the visible
 *           viewport. Relevance is the keyword floor: the viewer makes no
 *           paid model call. Its `model` field says when the DOM layer was
 *           missing and the map is colour pop-out only.
 * targets - every visible interactive element, flagged when it is under
 *           24 x 24 CSS px (WCAG 2.2 SC 2.5.8). The SC has a spacing
 *           exception this check does not measure, so a flagged target is a
 *           candidate, not a failure.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

import type { Page } from "playwright";
import { makeTempDir } from "../temp-files.js";

export interface HeatmapLayer {
  layer: "heatmap";
  persona: string;
  rows: number;
  cols: number;
  /** Row-major, 0-1, normalized so the hottest cell is 1. */
  cells: number[];
  model: string;
  computeMs: number;
}

export interface TargetBox { x: number; y: number; w: number; h: number; small: boolean; label: string }
export interface TargetsLayer { layer: "targets"; vw: number; vh: number; boxes: TargetBox[]; small: number }

export async function computeHeatmapLayer(page: Page, persona: string): Promise<HeatmapLayer> {
  const started = Date.now();
  const dir = await makeTempDir("view-heatmap");
  try {
    const shot = dir.file("viewport.png");
    // Viewport-relative rects need a viewport (not full-page) screenshot.
    await page.screenshot({ path: shot, fullPage: false });
    const { collectDomAttentionElements } = await import("../visual/attention-quality.js");
    const { analyzeAttention } = await import("../visual/attention-transport.js");
    const { personaStoredAccessibilityTraits } = await import("../visual/stored-accessibility-traits.js");
    const dom = await collectDomAttentionElements(page).catch(() => []);
    const traits = await personaStoredAccessibilityTraits(persona).catch(() => undefined);
    const r = await analyzeAttention(shot, persona, undefined, undefined, dom, undefined, undefined, undefined, traits);
    const cells = Array.from(r.saliencyMap.cells);
    const max = cells.reduce((m, v) => (v > m ? v : m), 0) || 1;
    return {
      layer: "heatmap",
      persona: r.persona,
      rows: r.saliencyMap.rows,
      cols: r.saliencyMap.cols,
      cells: cells.map((v) => Math.round((v / max) * 1000) / 1000),
      model: r.saliencyMap.attentionModel ?? (dom.length > 0 ? "visual+semantic" : "visual-only"),
      computeMs: Date.now() - started,
    };
  } finally {
    await dir.remove();
  }
}

const TARGET_SELECTOR = [
  "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
  "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]",
  "[role=menuitem]", "[role=switch]", "[onclick]", "[tabindex]:not([tabindex='-1'])",
].join(",");

export async function computeTargetsLayer(page: Page): Promise<TargetsLayer> {
  const out = await page.evaluate((selector: string) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const boxes: Array<{ x: number; y: number; w: number; h: number; small: boolean; label: string }> = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
      const label = (el.getAttribute("aria-label") || el.textContent || (el as HTMLInputElement).placeholder || el.tagName)
        .replace(/\s+/g, " ").trim().slice(0, 60);
      boxes.push({ x: r.left, y: r.top, w: r.width, h: r.height, small: r.width < 24 || r.height < 24, label });
      if (boxes.length >= 500) break;
    }
    return { vw, vh, boxes };
  }, TARGET_SELECTOR);
  return { layer: "targets", ...out, small: out.boxes.filter((b) => b.small).length };
}
