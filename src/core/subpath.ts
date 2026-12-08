/**
 * Parsing and formatting of PDF link subpaths, compatible with PDF++.
 *
 *   [[paper.pdf#page=3&selection=4,0,6,12&color=yellow]]
 *
 * - page:       1-based page number
 * - selection:  beginIndex,beginOffset,endIndex,endOffset
 *               Indices are positions in the page's text items (pdf.js getTextContent with
 *               includeMarkedContent + disableNormalization, marked-content entries skipped);
 *               offsets are character offsets inside those items.
 * - color:      a palette name (case-insensitive), "r,g,b", or "#rrggbb"
 * - annotation: id of a PDF annotation, e.g. "12R"
 * - offset:     left,top[,zoom] in PDF user-space coordinates
 * - rect:       left,bottom,right,top in PDF user-space coordinates
 * - height:     embed height in px (Obsidian core)
 * - endpage:    (PDF Nice extension) the selection ends on this later page; beginIndex/
 *               beginOffset refer to `page`, endIndex/endOffset to `endpage`.
 *               PDF++ does not support selections across pages.
 *
 * Pure module: no DOM, no Obsidian.
 */

export interface PdfSelection {
  beginIndex: number;
  beginOffset: number;
  endIndex: number;
  endOffset: number;
}

export interface PdfOffset {
  left: number;
  top: number;
  zoom?: number;
}

export interface PdfSubpath {
  page?: number;
  selection?: PdfSelection;
  color?: string;
  annotation?: string;
  offset?: PdfOffset;
  rect?: [number, number, number, number];
  height?: number;
  endPage?: number;
}

/** A selection on a single page. */
export interface PageSelection {
  page: number;
  selection: PdfSelection;
}

/** Item index/offset meaning "to the end of the page"; clamped when drawn. */
export const END_OF_PAGE = Number.MAX_SAFE_INTEGER;

function parseNumbers(value: string): number[] {
  return value.split(",").map((v) => parseFloat(v.trim()));
}

/** Puts the earlier endpoint first. */
export function normalizeSelection(sel: PdfSelection): PdfSelection {
  const { beginIndex, beginOffset, endIndex, endOffset } = sel;
  if (beginIndex > endIndex || (beginIndex === endIndex && beginOffset > endOffset)) {
    return { beginIndex: endIndex, beginOffset: endOffset, endIndex: beginIndex, endOffset: beginOffset };
  }
  return sel;
}

export function parseSubpath(subpath: string): PdfSubpath {
  const result: PdfSubpath = {};
  const s = subpath.replace(/^#/, "");
  if (!s) return result;

  for (const part of s.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (!value) continue;

    switch (key) {
      case "page": {
        const n = parseInt(value, 10);
        if (Number.isFinite(n) && n >= 1) result.page = n;
        break;
      }
      case "selection": {
        const n = parseNumbers(value);
        if (n.length === 4 && n.every((x) => Number.isInteger(x) && x >= 0)) {
          result.selection = {
            beginIndex: n[0]!,
            beginOffset: n[1]!,
            endIndex: n[2]!,
            endOffset: n[3]!,
          };
        }
        break;
      }
      case "color":
        result.color = value;
        break;
      case "annotation":
        result.annotation = value;
        break;
      case "offset": {
        const [left, top, zoom] = parseNumbers(value);
        if (Number.isFinite(top)) {
          result.offset = { left: Number.isFinite(left) ? left! : 0, top: top! };
          if (Number.isFinite(zoom)) result.offset.zoom = zoom;
        }
        break;
      }
      case "rect": {
        const n = parseNumbers(value);
        if (n.length === 4 && n.every(Number.isFinite)) result.rect = n as [number, number, number, number];
        break;
      }
      case "endpage": {
        const n = parseInt(value, 10);
        if (Number.isFinite(n) && n >= 1) result.endPage = n;
        break;
      }
      case "height": {
        const n = parseFloat(value);
        if (Number.isFinite(n) && n > 0) result.height = n;
        break;
      }
    }
  }
  // A one-page selection may be written backwards; across pages the order is fixed.
  if (result.endPage !== undefined && (!result.page || result.endPage <= result.page)) delete result.endPage;
  if (result.selection && result.endPage === undefined) result.selection = normalizeSelection(result.selection);
  return result;
}

/** Formats a subpath, including the leading "#". Returns "" if there is nothing to format. */
export function formatSubpath(sp: PdfSubpath): string {
  const parts: string[] = [];
  if (sp.page !== undefined) parts.push(`page=${sp.page}`);
  const multiPage = sp.endPage !== undefined && sp.page !== undefined && sp.endPage > sp.page;
  if (sp.selection) {
    const sel = multiPage ? sp.selection : normalizeSelection(sp.selection);
    parts.push(`selection=${sel.beginIndex},${sel.beginOffset},${sel.endIndex},${sel.endOffset}`);
  }
  if (multiPage && sp.selection) parts.push(`endpage=${sp.endPage}`);
  if (sp.annotation) parts.push(`annotation=${sp.annotation}`);
  if (sp.offset) {
    const { left, top, zoom } = sp.offset;
    parts.push(`offset=${round(left)},${round(top)}${zoom !== undefined ? `,${round(zoom)}` : ""}`);
  }
  if (sp.rect) parts.push(`rect=${sp.rect.map(round).join(",")}`);
  if (sp.color) parts.push(`color=${sp.color}`);
  if (sp.height !== undefined) parts.push(`height=${sp.height}`);
  return parts.length ? "#" + parts.join("&") : "";
}

/**
 * Splits a selection into one selection per page. A selection with `endpage`
 * becomes: start page from the begin point to the end of the page, full middle
 * pages, and the end page from its start to the end point.
 */
export function splitAcrossPages(sp: PdfSubpath): PageSelection[] {
  if (!sp.page || !sp.selection) return [];
  const { beginIndex, beginOffset, endIndex, endOffset } = sp.selection;
  if (sp.endPage === undefined || sp.endPage <= sp.page) return [{ page: sp.page, selection: sp.selection }];
  const out: PageSelection[] = [
    { page: sp.page, selection: { beginIndex, beginOffset, endIndex: END_OF_PAGE, endOffset: END_OF_PAGE } },
  ];
  for (let p = sp.page + 1; p < sp.endPage; p++) {
    out.push({ page: p, selection: { beginIndex: 0, beginOffset: 0, endIndex: END_OF_PAGE, endOffset: END_OF_PAGE } });
  }
  out.push({ page: sp.endPage, selection: { beginIndex: 0, beginOffset: 0, endIndex, endOffset } });
  return out;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Splits "folder/paper.pdf#page=3" into path and subpath (with "#"). */
export function splitLinktext(linktext: string): { path: string; subpath: string } {
  const i = linktext.indexOf("#");
  const path = i < 0 ? linktext : linktext.slice(0, i);
  const subpath = i < 0 ? "" : linktext.slice(i);
  return { path: safeDecode(path), subpath: safeDecode(subpath) };
}

function safeDecode(s: string): string {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
