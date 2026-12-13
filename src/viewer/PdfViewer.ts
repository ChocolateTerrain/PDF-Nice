/**
 * A self-contained PDF viewer built on our bundled pdf.js.
 *
 * No Obsidian imports: the host (the Obsidian view, or dev/ in a plain browser)
 * passes in bytes and callbacks. This class handles page layout, lazy rendering,
 * zoom, navigation to PDF++-style subpaths, text selection and highlight drawing.
 */
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
  TextLayer,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api";
import { containsPoint, type Rect } from "../core/geometry";
import { splitAcrossPages, type PdfSelection, type PdfSubpath } from "../core/subpath";
import { textForSelection, type TextItemLike } from "../core/text";
import { ensureWorker, pdfjs } from "./pdfjs";
import { IDX_ATTR, selectionFromRange, selectionRects } from "./textSelection";

/** pdf.js viewport units are PDF points; this makes scale 1 = 100 % of the printed size. */
const CSS_UNITS = 96 / 72;
const MIN_SCALE = 0.1;
const MAX_SCALE = 10;
/** Keep in sync with --pdfnice-page-gap in styles.css. */
const PAGE_GAP = 12;
const MAX_RENDERED_PAGES = 12;
/** Canvas size cap; above it the canvas resolution drops instead of the browser failing. */
const MAX_CANVAS_PIXELS = 16_777_216;
const ZOOM_RENDER_DELAY = 150;

export type ZoomMode = "custom" | "page-width" | "page-fit";

export interface HighlightSpec {
  id: string;
  selection: PdfSelection;
  /** Any CSS color. Opacity comes from the viewer's highlight opacity. */
  color: string;
  /** Free for the host, e.g. which note the highlight comes from. */
  data?: unknown;
}

export interface SelectionInfo {
  page: number;
  /** Set when the selection continues onto later pages. */
  endPage?: number;
  selection: PdfSelection;
  /** Raw text of the selection, built from the PDF's text items. */
  text: string;
}

export interface NavigateOptions {
  /** If set, briefly highlight the target selection in this CSS color. */
  flashColor?: string;
  flashDuration?: number;
}

export interface PdfViewerOptions {
  onPageChange?(page: number, pageCount: number): void;
  onHighlightClick?(highlight: HighlightSpec, evt: MouseEvent): void;
  onHighlightHover?(highlight: HighlightSpec, evt: MouseEvent, targetEl: HTMLElement): void;
  onContextMenu?(evt: MouseEvent): void;
  /** The user finished selecting text with the pointer (e.g. for auto-copy). */
  onSelectionEnd?(info: SelectionInfo): void;
  /** Lets the host put its own icons on toolbar buttons. */
  decorateButton?(button: HTMLButtonElement, icon: string): void;
}

const FALLBACK_GLYPHS: Record<string, string> = {
  "chevron-up": "▲",
  "chevron-down": "▼",
  "zoom-out": "−",
  "zoom-in": "+",
  "move-horizontal": "↔",
  "maximize": "⤢",
};

/** Drawn by the viewer itself (link flash, kept selection): not clickable, not a saved highlight. */
const FLASH_ID = "flash:";
const HELD_ID = "held:";
const isTransient = (spec: HighlightSpec) => spec.id.startsWith(FLASH_ID) || spec.id.startsWith(HELD_ID);

const sameSelection = (a: PdfSelection, b: PdfSelection) =>
  a.beginIndex === b.beginIndex &&
  a.beginOffset === b.beginOffset &&
  a.endIndex === b.endIndex &&
  a.endOffset === b.endOffset;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

interface HighlightBox {
  spec: HighlightSpec;
  rects: Rect[];
  els: HTMLElement[];
}

class PageView {
  readonly el: HTMLDivElement;
  private readonly canvasWrap: HTMLDivElement;
  private readonly highlightLayerEl: HTMLDivElement;
  textLayerEl: HTMLDivElement;

  private generation = 0;
  private renderedScale = 0;
  private textPromise: Promise<void> | null = null;
  private renderTask: RenderTask | null = null;
  private textLayer: TextLayer | null = null;
  private textContent: TextContent | null = null;
  /** The page's text items, indexed as in PDF++ links. */
  items: TextItemLike[] = [];
  textReady = false;
  hasContent = false;
  /** True when highlights could not be measured (page hidden); retried on resize. */
  highlightsStale = false;
  boxes: HighlightBox[] = [];

  constructor(
    private readonly viewer: PdfViewer,
    readonly proxy: PDFPageProxy,
    readonly number: number,
  ) {
    const doc = viewer.el.ownerDocument;
    this.el = doc.createElement("div");
    this.el.className = "pdfnice-page";
    this.el.dataset.page = String(number);
    this.canvasWrap = doc.createElement("div");
    this.canvasWrap.className = "pdfnice-canvas-wrap";
    this.highlightLayerEl = doc.createElement("div");
    this.highlightLayerEl.className = "pdfnice-highlight-layer";
    this.textLayerEl = doc.createElement("div");
    this.textLayerEl.className = "textLayer";
    this.el.append(this.canvasWrap, this.highlightLayerEl, this.textLayerEl);
  }

  viewport(scale = this.viewer.scale): PageViewport {
    return this.proxy.getViewport({ scale: scale * CSS_UNITS, rotation: this.viewer.rotation });
  }

  layout(): void {
    const vp = this.viewport();
    const s = this.el.style;
    s.width = `${Math.floor(vp.width)}px`;
    s.height = `${Math.floor(vp.height)}px`;
    s.setProperty("--scale-factor", String(vp.scale));
    s.setProperty("--user-unit", String(vp.userUnit ?? 1));
  }

  /** Renders canvas and text layer at the current scale. Resolves when the text layer is ready. */
  render(): Promise<void> {
    if (this.textPromise && this.renderedScale === this.viewer.scale) return this.textPromise;
    this.cancel();
    const gen = ++this.generation;
    this.renderedScale = this.viewer.scale;
    this.hasContent = true;
    const vp = this.viewport();
    this.renderCanvas(vp, gen);
    this.textPromise = this.renderText(vp, gen);
    return this.textPromise;
  }

  private renderCanvas(vp: PageViewport, gen: number): void {
    const doc = this.el.ownerDocument;
    const area = vp.width * vp.height;
    let outputScale = doc.defaultView?.devicePixelRatio || 1;
    if (area * outputScale * outputScale > MAX_CANVAS_PIXELS) outputScale = Math.sqrt(MAX_CANVAS_PIXELS / area);

    const canvas = doc.createElement("canvas");
    canvas.className = "pdfnice-canvas is-pending";
    canvas.width = Math.floor(vp.width * outputScale);
    canvas.height = Math.floor(vp.height * outputScale);
    this.canvasWrap.append(canvas);

    const task = this.proxy.render({
      canvas,
      viewport: vp,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
    });
    this.renderTask = task;
    task.promise.then(
      () => {
        if (gen !== this.generation) return canvas.remove();
        // Swap in the new canvas only once it is complete, so zooming never flashes blank.
        canvas.classList.remove("is-pending");
        for (const c of Array.from(this.canvasWrap.children)) if (c !== canvas) c.remove();
      },
      (err: unknown) => {
        canvas.remove();
        if (!(err instanceof pdfjs.RenderingCancelledException)) console.error("PDF Nice: page render failed", err);
      },
    );
  }

  private async renderText(vp: PageViewport, gen: number): Promise<void> {
    try {
      this.textContent ??= await this.proxy.getTextContent({
        // Same options as pdf.js's own viewer (and therefore Obsidian's and PDF++'s),
        // so that item indices in links match.
        includeMarkedContent: true,
        disableNormalization: true,
      });
      if (gen !== this.generation) return;
      this.items = this.textContent.items.filter((i): i is TextItem => "str" in i);

      const container = this.el.ownerDocument.createElement("div");
      container.className = "textLayer";
      const textLayer = new pdfjs.TextLayer({ textContentSource: this.textContent, container, viewport: vp });
      await textLayer.render();
      if (gen !== this.generation) return textLayer.cancel();

      textLayer.textDivs.forEach((div, i) => div.setAttribute(IDX_ATTR, String(i)));
      const end = this.el.ownerDocument.createElement("div");
      end.className = "endOfContent";
      container.append(end);

      this.viewer.beforeTextLayerRemoved(this);
      this.textLayer?.cancel();
      this.textLayer = textLayer;
      this.textLayerEl.replaceWith(container);
      this.textLayerEl = container;
      this.textReady = true;
      this.viewer.drawHighlights(this.number);
    } catch (err) {
      if (gen === this.generation) console.error("PDF Nice: text layer failed", err);
    }
  }

  /** Stops rendering in progress. What is already drawn stays (and scales with CSS) until replaced. */
  cancel(): void {
    this.generation++;
    this.renderedScale = 0;
    this.textPromise = null;
    this.renderTask?.cancel();
    this.renderTask = null;
  }

  /** Frees the canvas and text layer, e.g. when the page is far off screen. */
  unrender(): void {
    this.viewer.beforeTextLayerRemoved(this);
    this.cancel();
    this.textLayer?.cancel();
    this.textLayer = null;
    this.canvasWrap.replaceChildren();
    this.textLayerEl.replaceChildren();
    this.highlightLayerEl.replaceChildren();
    this.boxes = [];
    this.textReady = false;
    this.hasContent = false;
  }

  destroy(): void {
    this.unrender();
    this.proxy.cleanup();
  }

  drawHighlights(specs: HighlightSpec[]): void {
    this.highlightLayerEl.replaceChildren();
    this.boxes = [];
    this.highlightsStale = false;
    if (!this.textReady) return;
    const doc = this.el.ownerDocument;

    const measured: { spec: HighlightSpec; rects: Rect[]; area: number }[] = [];
    for (const spec of specs) {
      const rects = selectionRects(this.textLayerEl, this.el, spec.selection);
      if (rects.length) measured.push({ spec, rects, area: rects.reduce((sum, r) => sum + r.width * r.height, 0) });
      else if (this.el.offsetWidth === 0) this.highlightsStale = true;
    }
    // Smaller highlights go on top, so one inside a larger one stays visible and clickable.
    measured.sort((a, b) => b.area - a.area);

    // Boxes are opaque and the group is see-through, so overlapping highlights
    // (e.g. several links to the same text) do not add up to a stronger color.
    const group = (cls: string) => {
      const g = doc.createElement("div");
      g.className = `pdfnice-highlight-group ${cls}`;
      this.highlightLayerEl.append(g);
      return g;
    };
    const held = group("is-held");
    const saved = group("is-saved");
    const flash = group("is-flash");

    for (const { spec, rects } of measured) {
      const kind = spec.id.startsWith(HELD_ID) ? "is-held" : spec.id.startsWith(FLASH_ID) ? "is-flash" : "";
      const parent = kind === "is-held" ? held : kind === "is-flash" ? flash : saved;
      const els = rects.map((r) => {
        const div = doc.createElement("div");
        div.className = `pdfnice-highlight ${kind}`.trim();
        div.style.left = `${r.left * 100}%`;
        div.style.top = `${r.top * 100}%`;
        div.style.width = `${r.width * 100}%`;
        div.style.height = `${r.height * 100}%`;
        div.style.backgroundColor = spec.color;
        parent.append(div);
        return div;
      });
      this.boxes.push({ spec, rects, els });
    }
  }

  hitTest(evt: MouseEvent): HighlightBox | null {
    if (!this.boxes.length) return null;
    const r = this.el.getBoundingClientRect();
    const x = (evt.clientX - r.left) / r.width;
    const y = (evt.clientY - r.top) / r.height;
    // Last drawn wins, matching what is painted on top.
    for (let i = this.boxes.length - 1; i >= 0; i--) {
      const box = this.boxes[i]!;
      if (isTransient(box.spec)) continue;
      if (box.rects.some((rect) => containsPoint(rect, x, y))) return box;
    }
    return null;
  }
}

export class PdfViewer {
  readonly el: HTMLDivElement;
  readonly toolbarEl: HTMLDivElement;
  /** Empty toolbar area at the right end, for the host's own controls. */
  readonly toolbarExtraEl: HTMLDivElement;
  readonly scrollEl: HTMLDivElement;
  private readonly pagesEl: HTMLDivElement;

  scale = 1;
  rotation = 0;
  zoomMode: ZoomMode = "page-width";
  doc: PDFDocumentProxy | null = null;
  pages: PageView[] = [];
  currentPage = 1;

  private loadingTask: PDFDocumentLoadingTask | null = null;
  private pageLabels: string[] | null = null;
  private highlights = new Map<number, HighlightSpec[]>();
  private flashes = new Map<number, HighlightSpec[]>();
  /** The browser's text selection in this viewer, as of the last selectionchange. */
  private liveSelection: SelectionInfo | null = null;
  /** A selection the browser dropped (focus went elsewhere) that we keep showing. */
  private heldSelection: SelectionInfo | null = null;
  private pendingNavigation: [PdfSubpath, NavigateOptions] | null = null;
  private readonly abort = new AbortController();
  private readonly resizeObserver: ResizeObserver;
  private updateFrame = 0;
  private zoomRenderTimer = 0;
  private hovered: HighlightBox | null = null;
  private pointerDownAt: [number, number] | null = null;
  private readonly pageByEl = new WeakMap<Element, PageView>();

  private readonly pageInput: HTMLInputElement;
  private readonly pageCountEl: HTMLSpanElement;
  private readonly zoomLabel: HTMLSpanElement;

  constructor(
    parent: HTMLElement,
    private readonly opts: PdfViewerOptions = {},
  ) {
    const doc = parent.ownerDocument;
    const div = (cls: string) => {
      const d = doc.createElement("div");
      d.className = cls;
      return d;
    };

    this.el = div("pdfnice-viewer");
    this.toolbarEl = div("pdfnice-toolbar");
    this.scrollEl = div("pdfnice-scroll");
    this.pagesEl = div("pdfnice-pages");
    this.scrollEl.append(this.pagesEl);
    this.el.append(this.toolbarEl, this.scrollEl);
    parent.append(this.el);

    // Toolbar
    this.pageInput = doc.createElement("input");
    this.pageInput.className = "pdfnice-page-input";
    this.pageInput.type = "text";
    this.pageInput.inputMode = "numeric";
    this.pageInput.setAttribute("aria-label", "Page");
    this.pageCountEl = doc.createElement("span");
    this.pageCountEl.className = "pdfnice-page-count";
    this.zoomLabel = doc.createElement("span");
    this.zoomLabel.className = "pdfnice-zoom-label";
    this.toolbarExtraEl = div("pdfnice-toolbar-extra");

    const group = (...children: HTMLElement[]) => {
      const g = div("pdfnice-toolbar-group");
      g.append(...children);
      return g;
    };
    this.toolbarEl.append(
      group(
        this.button("chevron-up", "Previous page", () => this.scrollToPage(this.currentPage - 1)),
        this.button("chevron-down", "Next page", () => this.scrollToPage(this.currentPage + 1)),
        this.pageInput,
        this.pageCountEl,
      ),
      group(
        this.button("zoom-out", "Zoom out", () => this.setScale(this.scale / 1.2)),
        this.zoomLabel,
        this.button("zoom-in", "Zoom in", () => this.setScale(this.scale * 1.2)),
        this.button("move-horizontal", "Fit width", () => this.setZoomMode("page-width")),
        this.button("maximize", "Fit page", () => this.setZoomMode("page-fit")),
      ),
      this.toolbarExtraEl,
    );

    // Events. Everything is removed by destroy() through the abort signal.
    const signal = this.abort.signal;
    this.pageInput.addEventListener("change", () => this.goToPageLabel(this.pageInput.value), { signal });
    this.pageInput.addEventListener("focus", () => this.pageInput.select(), { signal });
    this.scrollEl.addEventListener("scroll", () => this.scheduleUpdate(), { signal, passive: true });
    this.scrollEl.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        this.setScale(this.scale * Math.exp(-e.deltaY * 0.0025), "custom", [e.clientX, e.clientY]);
      },
      { signal, passive: false },
    );
    this.pagesEl.addEventListener(
      "pointerdown",
      (e) => {
        this.pointerDownAt = [e.clientX, e.clientY];
        // A left click in the PDF ends the kept selection. Touch may be a scroll; onClick handles taps.
        if (e.button === 0 && e.pointerType === "mouse") this.clearKeptSelection();
        // pdf.js trick: while selecting, the endOfContent div covers the page so
        // dragging over gaps between text does not select the whole page.
        const layer = (e.target as Element | null)?.closest?.(".textLayer");
        layer?.classList.add("selecting");
      },
      { signal },
    );
    doc.addEventListener(
      "pointerup",
      () => {
        const wasSelecting = this.pagesEl.querySelector(".textLayer.selecting");
        this.pagesEl.querySelectorAll(".textLayer.selecting").forEach((l) => l.classList.remove("selecting"));
        if (!wasSelecting || !this.opts.onSelectionEnd) return;
        // Let the browser finish updating the selection first.
        setTimeout(() => {
          const info = this.getSelectionInfo();
          if (info) this.opts.onSelectionEnd?.(info);
        }, 0);
      },
      { signal },
    );
    doc.addEventListener("selectionchange", () => this.onSelectionChange(), { signal });
    this.pagesEl.addEventListener("pointermove", (e) => this.onPointerMove(e), { signal });
    this.pagesEl.addEventListener("click", (e) => this.onClick(e), { signal });
    this.el.addEventListener("contextmenu", (e) => this.opts.onContextMenu?.(e), { signal });

    this.resizeObserver = new ResizeObserver(() => this.onResize());
    this.resizeObserver.observe(this.scrollEl);
    this.updatePageControls();
  }

  private button(icon: string, title: string, onClick: () => void): HTMLButtonElement {
    const b = this.el.ownerDocument.createElement("button");
    b.className = "pdfnice-btn";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.textContent = FALLBACK_GLYPHS[icon] ?? title;
    this.opts.decorateButton?.(b, icon);
    b.addEventListener("click", onClick, { signal: this.abort.signal });
    return b;
  }

  // ---------------------------------------------------------------- loading

  async load(data: Uint8Array): Promise<void> {
    this.closeDocument();
    ensureWorker();
    const task = pdfjs.getDocument({ data, useSystemFonts: true });
    this.loadingTask = task;
    const doc = await task.promise;
    const proxies = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    const labels = await doc.getPageLabels().catch(() => null);
    if (this.loadingTask !== task) return; // closed or replaced meanwhile

    this.doc = doc;
    this.pageLabels = labels;
    this.pages = proxies.map((p, i) => new PageView(this, p, i + 1));
    for (const p of this.pages) {
      this.pageByEl.set(p.el, p);
      p.layout();
    }
    this.pagesEl.replaceChildren(...this.pages.map((p) => p.el));
    this.currentPage = 1;
    this.applyZoomMode();
    this.updatePageControls();
    this.update();

    const nav = this.pendingNavigation;
    this.pendingNavigation = null;
    if (nav) await this.navigate(...nav);
  }

  closeDocument(): void {
    this.liveSelection = null;
    this.heldSelection = null;
    for (const p of this.pages) p.destroy();
    this.pages = [];
    this.pagesEl.replaceChildren();
    this.hovered = null;
    this.doc = null;
    void this.loadingTask?.destroy();
    this.loadingTask = null;
  }

  destroy(): void {
    this.abort.abort();
    this.resizeObserver.disconnect();
    cancelAnimationFrame(this.updateFrame);
    clearTimeout(this.zoomRenderTimer);
    this.closeDocument();
    this.el.remove();
  }

  get pageCount(): number {
    return this.pages.length;
  }

  getPageLabel(page: number): string {
    return this.pageLabels?.[page - 1] || String(page);
  }

  // ---------------------------------------------------------------- zoom

  setZoomMode(mode: ZoomMode): void {
    this.zoomMode = mode;
    this.applyZoomMode();
  }

  private applyZoomMode(): void {
    if (this.zoomMode === "custom" || !this.pages.length) return this.updateZoomLabel();
    const page = this.pages[this.currentPage - 1] ?? this.pages[0]!;
    const vp = page.viewport(1);
    const width = this.scrollEl.clientWidth - 2 * PAGE_GAP;
    const height = this.scrollEl.clientHeight - 2 * PAGE_GAP;
    if (width <= 0 || height <= 0) return; // hidden; the resize observer retries
    let scale = width / vp.width;
    if (this.zoomMode === "page-fit") scale = Math.min(scale, height / vp.height);
    this.setScale(scale, this.zoomMode);
  }

  /**
   * @param anchor viewport point (clientX, clientY) that should stay over the same spot
   *   of the document; defaults to the top-left of the view.
   */
  setScale(scale: number, mode: ZoomMode = "custom", anchor?: [number, number]): void {
    this.zoomMode = mode;
    scale = clamp(scale, MIN_SCALE, MAX_SCALE);
    if (Math.abs(scale - this.scale) < 1e-4 || !this.pages.length) {
      this.scale = scale;
      return this.updateZoomLabel();
    }

    const box = this.scrollEl.getBoundingClientRect();
    const vx = anchor ? anchor[0] - box.left : 0;
    const vy = anchor ? anchor[1] - box.top : 0;
    const page = this.pageAtY(this.scrollEl.scrollTop + vy);
    const fx = (this.scrollEl.scrollLeft + vx - page.el.offsetLeft) / page.el.offsetWidth;
    const fy = (this.scrollEl.scrollTop + vy - page.el.offsetTop) / page.el.offsetHeight;

    this.scale = scale;
    for (const p of this.pages) {
      p.cancel();
      p.layout();
    }
    this.scrollEl.scrollLeft = page.el.offsetLeft + fx * page.el.offsetWidth - vx;
    this.scrollEl.scrollTop = page.el.offsetTop + fy * page.el.offsetHeight - vy;
    this.updateZoomLabel();

    // Re-render once zooming pauses; meanwhile the old canvases are stretched.
    clearTimeout(this.zoomRenderTimer);
    this.zoomRenderTimer = window.setTimeout(() => this.update(), ZOOM_RENDER_DELAY);
  }

  private updateZoomLabel(): void {
    this.zoomLabel.textContent = `${Math.round(this.scale * 100)}%`;
  }

  private onResize(): void {
    if (this.zoomMode !== "custom") this.applyZoomMode();
    for (const p of this.pages) if (p.highlightsStale) this.drawHighlights(p.number);
    this.scheduleUpdate();
  }

  // ---------------------------------------------------------------- scrolling & rendering

  private scheduleUpdate(): void {
    if (this.updateFrame) return;
    this.updateFrame = requestAnimationFrame(() => {
      this.updateFrame = 0;
      this.update();
    });
  }

  /** The page at a vertical position in the scroll content (binary search). */
  private pageAtY(y: number): PageView {
    let lo = 0;
    let hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid]!.el.offsetTop - PAGE_GAP / 2 <= y) lo = mid;
      else hi = mid - 1;
    }
    return this.pages[lo]!;
  }

  private update(): void {
    if (!this.pages.length) return;
    const top = this.scrollEl.scrollTop;
    const h = this.scrollEl.clientHeight;
    if (h === 0) return;

    const current = this.pageAtY(top + h * 0.3).number;
    if (current !== this.currentPage) {
      this.currentPage = current;
      this.updatePageControls();
    }

    // Render what is visible plus one screen above and below, nearest first.
    const lo = top - h;
    const hi = top + 2 * h;
    const wanted = this.pages
      .filter((p) => p.el.offsetTop + p.el.offsetHeight >= lo && p.el.offsetTop <= hi)
      .sort((a, b) => Math.abs(a.number - current) - Math.abs(b.number - current));
    for (const p of wanted) void p.render();

    // Free far-away pages.
    const rendered = this.pages.filter((p) => p.hasContent && !wanted.includes(p));
    const excess = rendered.length + wanted.length - MAX_RENDERED_PAGES;
    if (excess > 0) {
      rendered
        .sort((a, b) => Math.abs(b.number - current) - Math.abs(a.number - current))
        .slice(0, excess)
        .forEach((p) => p.unrender());
    }
  }

  private updatePageControls(): void {
    this.pageInput.value = this.pages.length ? this.getPageLabel(this.currentPage) : "";
    this.pageCountEl.textContent = this.pages.length ? `/ ${this.pages.length}` : "";
    this.opts.onPageChange?.(this.currentPage, this.pages.length);
  }

  private goToPageLabel(value: string): void {
    const v = value.trim();
    const byLabel = this.pageLabels?.indexOf(v) ?? -1;
    const page = byLabel >= 0 ? byLabel + 1 : parseInt(v, 10);
    if (Number.isFinite(page)) this.scrollToPage(page);
    else this.updatePageControls();
  }

  scrollToPage(page: number, offsetInPage = 0): void {
    const p = this.pages[clamp(page, 1, this.pages.length) - 1];
    if (!p) return;
    this.scrollEl.scrollTop = p.el.offsetTop - PAGE_GAP + offsetInPage;
    this.scheduleUpdate();
  }

  /** Scrolls to the target of a PDF++-style subpath. Waits for loading if needed. */
  async navigate(sp: PdfSubpath, opts: NavigateOptions = {}): Promise<void> {
    if (!this.pages.length) {
      this.pendingNavigation = [sp, opts];
      return;
    }
    const page = this.pages[clamp(sp.page ?? 1, 1, this.pages.length) - 1]!;

    if (sp.selection) {
      const segments = splitAcrossPages({ ...sp, page: page.number });
      const firstSel = segments[0]!.selection;
      this.scrollToPage(page.number);
      await page.render();
      const rects = selectionRects(page.textLayerEl, page.el, firstSel);
      const first = rects[0];
      if (first) {
        const y = page.el.offsetTop + first.top * page.el.offsetHeight;
        const x = page.el.offsetLeft + first.left * page.el.offsetWidth;
        this.scrollEl.scrollTop = y - this.scrollEl.clientHeight * 0.25;
        if (x > this.scrollEl.scrollLeft + this.scrollEl.clientWidth || x < this.scrollEl.scrollLeft) {
          this.scrollEl.scrollLeft = x - PAGE_GAP;
        }
      }
      if (opts.flashColor) {
        for (const seg of segments) {
          if (seg.page > this.pages.length) break;
          this.flash(seg.page, seg.selection, opts.flashColor, opts.flashDuration);
        }
      }
      return;
    }

    const point = sp.offset ? [sp.offset.left, sp.offset.top] : sp.rect ? [sp.rect[0], sp.rect[3]] : null;
    if (point) {
      const [x, y] = page.viewport().convertToViewportPoint(point[0]!, point[1]!) as [number, number];
      this.scrollToPage(page.number, y);
      this.scrollEl.scrollLeft = page.el.offsetLeft + x - PAGE_GAP;
      return;
    }
    this.scrollToPage(page.number);
  }

  // ---------------------------------------------------------------- selection & highlights

  /**
   * The current text selection, if it lies in this viewer. A selection over a page
   * break (common in papers, where a paragraph continues on the next page) has
   * `endPage`: begin refers to `page`, end to `endPage`.
   */
  getSelectionInfo(): SelectionInfo | null {
    const sel = this.el.ownerDocument.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!this.pagesEl.contains(range.commonAncestorContainer)) return null;

    // Pages the range touches that have text to select.
    const touched = this.pages.filter((p) => p.textReady && range.intersectsNode(p.el));
    const first = touched[0];
    const last = touched[touched.length - 1];
    if (!first || !last) return null;

    if (first === last) {
      const selection = selectionFromRange(range, first.textLayerEl);
      if (!selection) return null;
      return { page: first.number, selection, text: textForSelection(first.items, selection) };
    }

    const head = selectionFromRange(range, first.textLayerEl);
    const tail = selectionFromRange(range, last.textLayerEl);
    if (!head && !tail) return null;
    if (!tail) return { page: first.number, selection: head!, text: textForSelection(first.items, head!) };
    if (!head) return { page: last.number, selection: tail, text: textForSelection(last.items, tail) };

    const selection: PdfSelection = {
      beginIndex: head.beginIndex,
      beginOffset: head.beginOffset,
      endIndex: tail.endIndex,
      endOffset: tail.endOffset,
    };
    const text = splitAcrossPages({ page: first.number, endPage: last.number, selection })
      .map(({ page, selection: s }) => textForSelection(this.pages[page - 1]?.items ?? [], s))
      .join("\n");
    return { page: first.number, endPage: last.number, selection, text };
  }

  /**
   * The selection the user sees: the browser's, or the one kept visible after
   * focus moved elsewhere (e.g. to a note next to the PDF).
   */
  currentSelection(): SelectionInfo | null {
    return this.getSelectionInfo() ?? this.heldSelection;
  }

  /**
   * A window has only one text selection, so clicking into a note drops the one
   * in the PDF. Keep showing it until the user clicks in the PDF, selects
   * something else there, or a saved highlight covers the same text.
   */
  private onSelectionChange(): void {
    const info = this.getSelectionInfo();
    const lost = this.liveSelection;
    this.liveSelection = info;
    if (info) this.hold(null);
    else if (lost) this.hold(lost);
  }

  private clearKeptSelection(): void {
    this.liveSelection = null;
    this.hold(null);
  }

  private hold(info: SelectionInfo | null): void {
    const previous = this.heldSelection;
    this.heldSelection = info && !this.isHighlighted(info) ? info : null;
    if (previous === this.heldSelection) return;
    const pages = new Set([previous, this.heldSelection].flatMap((i) => (i ? splitAcrossPages(i) : [])).map((s) => s.page));
    for (const page of pages) this.drawHighlights(page);
  }

  private isHighlighted(info: SelectionInfo): boolean {
    return splitAcrossPages(info).every((seg) =>
      this.highlights.get(seg.page)?.some((h) => sameSelection(h.selection, seg.selection)),
    );
  }

  /**
   * Zooming, resizing and scrolling far away replace a page's text elements,
   * which would drop or distort a browser selection in them: keep it ourselves.
   */
  beforeTextLayerRemoved(page: PageView): void {
    const live = this.liveSelection;
    if (!live || !page.textReady || page.number < live.page || page.number > (live.endPage ?? live.page)) return;
    if (this.pagesEl.querySelector(".textLayer.selecting")) return; // still dragging
    this.liveSelection = null;
    this.hold(live);
    if (this.getSelectionInfo()) this.el.ownerDocument.getSelection()?.removeAllRanges();
  }

  /** The highlight under the pointer, if any (e.g. for a context menu). */
  highlightAt(evt: MouseEvent): HighlightSpec | null {
    return this.pageOf(evt.target as Node)?.hitTest(evt)?.spec ?? null;
  }

  private pageOf(node: Node): PageView | null {
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const pageEl = el?.closest(".pdfnice-page");
    return pageEl ? (this.pageByEl.get(pageEl) ?? null) : null;
  }

  /** Replaces all persistent highlights. Keys are 1-based page numbers. */
  setHighlights(highlights: Map<number, HighlightSpec[]>): void {
    const touched = new Set([...this.highlights.keys(), ...highlights.keys()]);
    this.highlights = highlights;
    // The kept selection became a real highlight (its pages are in `touched`).
    if (this.heldSelection && this.isHighlighted(this.heldSelection)) this.heldSelection = null;
    for (const page of touched) this.drawHighlights(page);
  }

  /** Shows a selection briefly, e.g. after following a link. */
  flash(page: number, selection: PdfSelection, color: string, duration = 2000): void {
    const spec: HighlightSpec = { id: `${FLASH_ID}${Date.now()}`, selection, color };
    this.flashes.set(page, [...(this.flashes.get(page) ?? []), spec]);
    this.drawHighlights(page);
    window.setTimeout(() => {
      const rest = (this.flashes.get(page) ?? []).filter((s) => s !== spec);
      if (rest.length) this.flashes.set(page, rest);
      else this.flashes.delete(page);
      this.drawHighlights(page);
    }, duration);
  }

  drawHighlights(page: number): void {
    const p = this.pages[page - 1];
    if (!p) return;
    const held = (this.heldSelection ? splitAcrossPages(this.heldSelection) : [])
      .filter((seg) => seg.page === page)
      .map((seg): HighlightSpec => ({ id: HELD_ID, selection: seg.selection, color: "" })); // colored by CSS
    p.drawHighlights([...held, ...(this.highlights.get(page) ?? []), ...(this.flashes.get(page) ?? [])]);
    if (this.hovered && !p.boxes.includes(this.hovered)) this.hovered = null;
  }

  private onPointerMove(evt: PointerEvent): void {
    const page = this.pageOf(evt.target as Node);
    const box = page?.hitTest(evt) ?? null;
    if (box === this.hovered) return;
    this.hovered?.els.forEach((e) => e.classList.remove("is-hovered"));
    this.hovered = box;
    this.pagesEl.classList.toggle("is-over-highlight", !!box);
    if (!box) return;
    box.els.forEach((e) => e.classList.add("is-hovered"));
    this.opts.onHighlightHover?.(box.spec, evt, box.els[0]!);
  }

  private onClick(evt: MouseEvent): void {
    const down = this.pointerDownAt;
    if (down && Math.hypot(evt.clientX - down[0], evt.clientY - down[1]) > 3) return; // a drag, not a click
    if (!this.el.ownerDocument.getSelection()?.isCollapsed) return;
    this.clearKeptSelection();
    const box = this.pageOf(evt.target as Node)?.hitTest(evt);
    if (box) this.opts.onHighlightClick?.(box.spec, evt);
  }
}
