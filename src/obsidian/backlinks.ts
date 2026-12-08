/** Finds links from notes into a PDF's text, using only the public metadata cache. */
import type { App, TFile } from "obsidian";
import { parseSubpath, splitAcrossPages, splitLinktext } from "../core/subpath";
import type { HighlightSpec } from "../viewer/PdfViewer";

export interface BacklinkData {
  sourcePath: string;
  /** 0-based line of the link in the note. */
  line: number;
  /** Character range of the whole link ([[...]] or [..](..)) in the note. */
  start: number;
  end: number;
  linktext: string;
  /** The link's `color=` value, if any. */
  color?: string;
}

/**
 * Highlights for every `[[file.pdf#page=..&selection=..]]` link or embed that
 * points at `pdf`, grouped by page. A link that spans pages gives one highlight
 * per page, sharing the same id.
 */
export function collectBacklinkHighlights(
  app: App,
  pdf: TFile,
  colorFor: (color: string | undefined) => string,
): Map<number, HighlightSpec[]> {
  const byPage = new Map<number, HighlightSpec[]>();

  for (const [sourcePath, targets] of Object.entries(app.metadataCache.resolvedLinks)) {
    if (!targets[pdf.path]) continue;
    const cache = app.metadataCache.getCache(sourcePath);
    if (!cache) continue;

    for (const ref of [...(cache.links ?? []), ...(cache.embeds ?? [])]) {
      const { path, subpath } = splitLinktext(ref.link);
      if (!subpath) continue;
      const sp = parseSubpath(subpath);
      if (!sp.page || !sp.selection) continue;
      if (app.metadataCache.getFirstLinkpathDest(path, sourcePath)?.path !== pdf.path) continue;

      const data: BacklinkData = {
        sourcePath,
        line: ref.position.start.line,
        start: ref.position.start.offset,
        end: ref.position.end.offset,
        linktext: ref.link,
        color: sp.color,
      };
      const id = `${sourcePath}:${ref.position.start.offset}`;
      const color = colorFor(sp.color);
      for (const seg of splitAcrossPages(sp)) {
        const list = byPage.get(seg.page) ?? [];
        list.push({ id, selection: seg.selection, color, data });
        byPage.set(seg.page, list);
      }
    }
  }
  return byPage;
}
