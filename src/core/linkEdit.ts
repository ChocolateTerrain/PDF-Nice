/** Edits to link text inside notes. Pure module: no DOM, no Obsidian. */

/**
 * Rewrites the `color=` of one link inside a note's text. `start`/`end` delimit
 * the link. Returns null if the text there no longer looks like the link.
 */
export function setLinkColor(note: string, start: number, end: number, color: string): string | null {
  const link = note.slice(start, end);
  if (!/selection=/.test(link)) return null;
  const updated = /([#&])color=[^&|\])\s]*/.test(link)
    ? link.replace(/([#&])color=[^&|\])\s]*/, `$1color=${color}`)
    : link.replace(/(selection=[\d,]+(?:&endpage=\d+)?)/, `$1&color=${color}`);
  return note.slice(0, start) + updated + note.slice(end);
}
