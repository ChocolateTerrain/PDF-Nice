/**
 * Standalone harness: runs the viewer in a plain browser, without Obsidian.
 * `npm run dev:web`, then open http://localhost:8000 (styles.css is bundled into dist/main.css).
 */
import "../styles.css";
import { formatSubpath, parseSubpath, splitAcrossPages } from "../src/core/subpath";
import { PdfViewer, type HighlightSpec } from "../src/viewer/PdfViewer";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const out = $<HTMLElement>("out");
const highlights = new Map<number, HighlightSpec[]>();

const viewer = new PdfViewer($("viewer"), {
  onHighlightClick: (h) => (out.textContent = `Clicked highlight ${h.id}`),
  onSelectionEnd: (info) => (out.dataset.selectionEnd = JSON.stringify(info)),
  onContextMenu: (e) => {
    if (viewer.getSelectionInfo()) e.preventDefault();
  },
});
// Expose for debugging / automated checks.
(window as unknown as { viewer: PdfViewer }).viewer = viewer;

async function open(file: Blob): Promise<void> {
  highlights.clear();
  await viewer.load(new Uint8Array(await file.arrayBuffer()));
  out.textContent = `${viewer.pageCount} pages loaded.`;
}

$<HTMLInputElement>("file").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) void open(f);
});
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files[0];
  if (f) void open(f);
});

document.addEventListener("selectionchange", () => {
  const info = viewer.getSelectionInfo();
  if (!info) return;
  const subpath = formatSubpath({ page: info.page, endPage: info.endPage, selection: info.selection, color: "yellow" });
  out.textContent = `[[file.pdf${subpath}]]\n${info.text}`;
});

$("go").addEventListener("click", () => {
  void viewer.navigate(parseSubpath($<HTMLInputElement>("subpath").value), { flashColor: "rgb(255, 208, 0)" });
});

$("highlight").addEventListener("click", () => {
  const info = viewer.getSelectionInfo();
  if (!info) return;
  const id = `h${Date.now()}`;
  for (const seg of splitAcrossPages(info)) {
    const list = highlights.get(seg.page) ?? [];
    list.push({ id, selection: seg.selection, color: "rgb(234, 82, 82)" });
    highlights.set(seg.page, list);
  }
  viewer.setHighlights(new Map(highlights));
  document.getSelection()?.removeAllRanges();
});

// ?file=/sample.pdf loads a file served from dev/.
const param = new URLSearchParams(location.search).get("file");
if (param) void fetch(param).then((r) => r.blob()).then(open);
