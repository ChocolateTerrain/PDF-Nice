/**
 * Maps between DOM selections in a pdf.js text layer and PDF++-style
 * {beginIndex, beginOffset, endIndex, endOffset} selections.
 *
 * Every text-item span in the layer carries data-idx="<item index>".
 * Uses only DOM APIs (no Obsidian) and avoids `instanceof` so that it also works
 * in other windows (Obsidian pop-out windows have their own globals).
 */
import { mergeLineRects, type Rect } from "../core/geometry";
import { normalizeSelection, type PdfSelection } from "../core/subpath";

export const IDX_ATTR = "data-idx";
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_TEXT = 4;

function closestSpan(node: Node, layer: HTMLElement): HTMLElement | null {
  const el = node.nodeType === ELEMENT_NODE ? (node as Element) : node.parentElement;
  const span = el?.closest<HTMLElement>(`[${IDX_ATTR}]`) ?? null;
  return span && layer.contains(span) ? span : null;
}

function spanIndex(span: HTMLElement): number {
  return Number(span.getAttribute(IDX_ATTR));
}

function textLength(node: Node): number {
  return node.textContent?.length ?? 0;
}

/** Character offset of the DOM point (node, offset) inside `span`. */
function charOffsetIn(span: HTMLElement, node: Node, offset: number): number {
  if (node.nodeType === TEXT_NODE) {
    let total = 0;
    const walker = span.ownerDocument.createTreeWalker(span, SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (t === node) return total + offset;
      total += textLength(t);
    }
    return total;
  }
  // Element point: `offset` counts child nodes.
  let total = 0;
  const children = node.childNodes;
  for (let i = 0; i < Math.min(offset, children.length); i++) total += textLength(children[i]!);
  return node === span ? total : textLength(span);
}

interface Position {
  index: number;
  offset: number;
}

/** Resolves a DOM boundary point that is not inside any text span (e.g. between spans). */
function positionBetweenSpans(node: Node, offset: number, layer: HTMLElement, isStart: boolean): Position | null {
  const point = layer.ownerDocument.createRange();
  point.setStart(node, offset);
  point.collapse(true);
  const spans = Array.from(layer.querySelectorAll<HTMLElement>(`[${IDX_ATTR}]`));
  if (isStart) {
    for (const s of spans) if (point.comparePoint(s, 0) >= 0) return { index: spanIndex(s), offset: 0 };
  } else {
    for (let i = spans.length - 1; i >= 0; i--) {
      const s = spans[i]!;
      if (point.comparePoint(s, s.childNodes.length) <= 0) return { index: spanIndex(s), offset: textLength(s) };
    }
  }
  return null;
}

function resolvePoint(node: Node, offset: number, layer: HTMLElement, isStart: boolean): Position | null {
  if (!layer.contains(node)) {
    // The endpoint is outside this page: clamp to the first/last span of the page.
    const spans = layer.querySelectorAll<HTMLElement>(`[${IDX_ATTR}]`);
    const s = isStart ? spans[0] : spans[spans.length - 1];
    if (!s) return null;
    return { index: spanIndex(s), offset: isStart ? 0 : textLength(s) };
  }
  const span = closestSpan(node, layer);
  if (span) return { index: spanIndex(span), offset: charOffsetIn(span, node, offset) };
  return positionBetweenSpans(node, offset, layer, isStart);
}

/** Converts a DOM range to a selection on the page whose text layer is `layer`. */
export function selectionFromRange(range: Range, layer: HTMLElement): PdfSelection | null {
  const begin = resolvePoint(range.startContainer, range.startOffset, layer, true);
  const end = resolvePoint(range.endContainer, range.endOffset, layer, false);
  if (!begin || !end) return null;
  const sel = normalizeSelection({
    beginIndex: begin.index,
    beginOffset: begin.offset,
    endIndex: end.index,
    endOffset: end.offset,
  });
  if (sel.beginIndex === sel.endIndex && sel.beginOffset === sel.endOffset) return null;
  return sel;
}

function domPoint(span: HTMLElement, charOffset: number): { node: Node; offset: number } {
  const walker = span.ownerDocument.createTreeWalker(span, SHOW_TEXT);
  let remaining = charOffset;
  let last: Node | null = null;
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const len = textLength(t);
    if (remaining <= len) return { node: t, offset: remaining };
    remaining -= len;
    last = t;
  }
  return last ? { node: last, offset: textLength(last) } : { node: span, offset: 0 };
}

/** The DOM range for a selection, or null if the layer lacks the spans. */
export function rangeForSelection(layer: HTMLElement, sel: PdfSelection): Range | null {
  // Empty text items have no span, and END_OF_PAGE points past the last one:
  // snap to the nearest span inside the selection.
  const spans = Array.from(layer.querySelectorAll<HTMLElement>(`[${IDX_ATTR}]`));
  let begin: HTMLElement | undefined;
  let beginOffset = 0;
  let end: HTMLElement | undefined;
  let endOffset = 0;
  for (const s of spans) {
    const i = spanIndex(s);
    if (!begin && i >= sel.beginIndex) {
      begin = s;
      beginOffset = i === sel.beginIndex ? sel.beginOffset : 0;
    }
    if (i <= sel.endIndex) {
      end = s;
      endOffset = i === sel.endIndex ? sel.endOffset : textLength(s);
    }
  }
  if (!begin || !end || spanIndex(begin) > spanIndex(end)) return null;
  const a = domPoint(begin, beginOffset);
  const b = domPoint(end, endOffset);
  const range = layer.ownerDocument.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
  } catch {
    return null;
  }
  return range;
}

/**
 * The boxes a selection covers, as fractions (0..1) of the page box, merged per line.
 * Fractions stay valid when the zoom changes. Returns [] if the page is not laid out
 * (e.g. its view is hidden).
 */
export function selectionRects(layer: HTMLElement, pageEl: HTMLElement, sel: PdfSelection): Rect[] {
  const range = rangeForSelection(layer, sel);
  const page = pageEl.getBoundingClientRect();
  if (!range || page.width === 0 || page.height === 0) return [];
  const px: Rect[] = Array.from(range.getClientRects(), (r) => ({
    left: r.left - page.left,
    top: r.top - page.top,
    width: r.width,
    height: r.height,
  }));
  return mergeLineRects(px).map((r) => ({
    left: r.left / page.width,
    top: r.top / page.height,
    width: r.width / page.width,
    height: r.height / page.height,
  }));
}
