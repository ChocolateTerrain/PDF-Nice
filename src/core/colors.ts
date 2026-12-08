/** Highlight colors. Pure module: no DOM, no Obsidian. */

export interface PaletteColor {
  name: string;
  /** "#rrggbb" */
  hex: string;
}

/** Same names as PDF++'s defaults, so existing `color=...` links keep their colors. */
export const DEFAULT_PALETTE: PaletteColor[] = [
  { name: "Yellow", hex: "#ffd000" },
  { name: "Red", hex: "#ea5252" },
  { name: "Note", hex: "#086ddd" },
  { name: "Important", hex: "#bb61e5" },
];

export type Rgb = [number, number, number];

export function hexToRgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]: Rgb): string {
  return "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}

/**
 * Resolves the `color` value of a link: a palette name, "r,g,b" or "#hex".
 * Returns null for unknown names.
 */
export function resolveColor(color: string | undefined, palette: PaletteColor[]): Rgb | null {
  if (!color) return null;
  const c = color.trim();
  const named = palette.find((p) => p.name.toLowerCase() === c.toLowerCase());
  if (named) return hexToRgb(named.hex);
  const parts = c.split(",").map((v) => Number(v.trim()));
  if (parts.length === 3 && parts.every((v) => Number.isFinite(v) && v >= 0 && v <= 255)) return parts as Rgb;
  return hexToRgb(c);
}

export function rgbToCss([r, g, b]: Rgb, alpha = 1): string {
  return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** The value to write into a link's `color=`: lower-case palette name, as PDF++ does. */
export function colorLinkValue(color: PaletteColor): string {
  return color.name.toLowerCase();
}

/**
 * Reads the palette from PDF++'s settings (its data.json): `colors` maps a
 * name to a hex color. Returns null if there is none.
 */
export function paletteFromPdfPlus(data: unknown): PaletteColor[] | null {
  const colors = (data as { colors?: unknown } | null)?.colors;
  if (!colors || typeof colors !== "object") return null;
  const out: PaletteColor[] = [];
  for (const [name, value] of Object.entries(colors as Record<string, unknown>)) {
    if (typeof value !== "string" || !name.trim()) continue;
    const rgb = hexToRgb(value);
    if (rgb) out.push({ name: name.trim(), hex: rgbToHex(rgb) });
  }
  return out.length ? out : null;
}

/** Adds colors to a palette; a color with an existing name (case-insensitive) replaces it. */
export function mergePalette(palette: PaletteColor[], incoming: PaletteColor[]): PaletteColor[] {
  const out = palette.map((c) => ({ ...c }));
  for (const c of incoming) {
    const i = out.findIndex((o) => o.name.toLowerCase() === c.name.toLowerCase());
    if (i >= 0) out[i] = { ...c };
    else out.push({ ...c });
  }
  return out;
}
