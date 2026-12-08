/** Finds links from notes into a PDF's text, using only the public metadata cache. */
import type { App, TFile } from "obsidian";
import { parseSubpath, splitLinktext } from "../core/subpath";
import type { HighlightSpec } from "../viewer/PdfViewer";

export interface BacklinkData {
  sourcePath: string;
  /** 0-based line of the link in the note. */
  line: number;
  linktext: string;
}

/**
 * Highlights for every `[[file.pdf#page=..&selection=..]]` link or embed that
 * points at `pdf`, grouped by page.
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

      const data: BacklinkData = { sourcePath, line: ref.position.start.line, linktext: ref.link };
      const list = byPage.get(sp.page) ?? [];
      list.push({
        id: `${sourcePath}:${ref.position.start.offset}`,
        selection: sp.selection,
        color: colorFor(sp.color),
        data,
      });
      byPage.set(sp.page, list);
    }
  }
  return byPage;
}
