/** Rectangle helpers. Pure module: no DOM, no Obsidian. */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const right = (r: Rect) => r.left + r.width;
const bottom = (r: Rect) => r.top + r.height;

function union(a: Rect, b: Rect): Rect {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  return { left, top, width: Math.max(right(a), right(b)) - left, height: Math.max(bottom(a), bottom(b)) - top };
}

function sameLine(a: Rect, b: Rect): boolean {
  const overlap = Math.min(bottom(a), bottom(b)) - Math.max(a.top, b.top);
  return overlap >= 0.5 * Math.min(a.height, b.height);
}

function touching(a: Rect, b: Rect): boolean {
  const gap = 0.6 * Math.min(a.height, b.height);
  return b.left <= right(a) + gap && right(b) >= a.left - gap;
}

/**
 * Merges rectangles that sit on the same line and touch, so that a highlight is
 * one box per line instead of one per glyph run. Works in any unit, as long as x
 * and y use the same one (e.g. CSS px).
 */
export function mergeLineRects(rects: Rect[], minSize = 0.5): Rect[] {
  let rs = rects.filter((r) => r.width >= minSize && r.height >= minSize).map((r) => ({ ...r }));
  let changed = true;
  while (changed) {
    changed = false;
    const out: Rect[] = [];
    for (const r of rs) {
      const i = out.findIndex((o) => sameLine(o, r) && touching(o, r));
      if (i >= 0) {
        out[i] = union(out[i]!, r);
        changed = true;
      } else {
        out.push(r);
      }
    }
    rs = out;
  }
  return rs.sort((a, b) => a.top - b.top || a.left - b.left);
}

export function containsPoint(r: Rect, x: number, y: number): boolean {
  return x >= r.left && x <= right(r) && y >= r.top && y <= bottom(r);
}
