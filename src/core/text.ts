/** Text helpers: selected-text extraction and copy templates. Pure module: no DOM, no Obsidian. */
import type { PdfSelection } from "./subpath";

/** A page's text items, as the text layer indexes them. */
export interface TextItemLike {
  str: string;
  hasEOL?: boolean;
}

/** The text covered by a selection, built from the page's text items (not from the DOM). */
export function textForSelection(items: TextItemLike[], sel: PdfSelection): string {
  let out = "";
  const last = Math.min(sel.endIndex, items.length - 1);
  for (let i = sel.beginIndex; i <= last; i++) {
    const item = items[i]!;
    const from = i === sel.beginIndex ? sel.beginOffset : 0;
    const to = i === sel.endIndex ? sel.endOffset : item.str.length;
    out += item.str.slice(from, to);
    if (i < last && item.hasEOL) out += "\n";
  }
  return out;
}

export interface NormalizeOptions {
  /** "exam-\nple" -> "example" */
  joinHyphenatedWords?: boolean;
}

/** Joins lines and collapses whitespace so the text reads as one paragraph. */
export function normalizeText(text: string, opts: NormalizeOptions = {}): string {
  let t = text.replace(/\r\n?/g, "\n");
  if (opts.joinHyphenatedWords ?? true) t = t.replace(/(\p{L})[-­]\s*\n\s*(\p{Ll})/gu, "$1$2");
  return t
    .replace(/\s*\n\s*/g, " ")
    .replace(/[ \t ]+/g, " ")
    .trim();
}

export type TemplateVars = Record<string, string | number | undefined>;

/** Replaces {{name}} placeholders. Unknown names become "". No code is evaluated. */
export function renderTemplate(template: string, vars: TemplateVars): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => {
    const v = vars[key];
    return v === undefined ? "" : String(v);
  });
}
