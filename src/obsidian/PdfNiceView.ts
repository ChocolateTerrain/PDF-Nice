import { FileView, Keymap, Menu, Notice, type TFile, type WorkspaceLeaf, setIcon } from "obsidian";
import { colorLinkValue, type PaletteColor } from "../core/colors";
import { formatSubpath, parseSubpath } from "../core/subpath";
import { normalizeText, renderTemplate, type TemplateVars } from "../core/text";
import type PdfNicePlugin from "../main";
import { PdfViewer, type HighlightSpec, type SelectionInfo } from "../viewer/PdfViewer";
import { collectBacklinkHighlights, type BacklinkData } from "./backlinks";
import type { CopyTemplate } from "./settings";

export const VIEW_TYPE = "pdf-nice";

export class PdfNiceView extends FileView {
  viewer: PdfViewer | null = null;
  private loadToken = 0;
  private colorButtons = new Map<string, HTMLElement>();

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: PdfNicePlugin,
  ) {
    super(leaf);
  }

  override getViewType(): string {
    return VIEW_TYPE;
  }

  override getDisplayText(): string {
    return this.file?.basename ?? "PDF";
  }

  override getIcon(): string {
    return "file-text";
  }

  override canAcceptExtension(extension: string): boolean {
    return extension === "pdf";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.addClass("pdfnice-view-content");
    this.viewer = new PdfViewer(this.contentEl, {
      decorateButton: (b, icon) => {
        b.empty();
        setIcon(b, icon);
        b.addClass("clickable-icon");
      },
      onContextMenu: (evt) => this.onContextMenu(evt),
      onHighlightClick: (h, evt) => void this.openBacklink(h, evt),
      onHighlightHover: (h, evt, el) => this.hoverBacklink(h, evt, el),
    });
    this.buildToolbarExtras();
    this.applyAppearance();
  }

  override async onClose(): Promise<void> {
    this.loadToken++;
    this.viewer?.destroy();
    this.viewer = null;
  }

  override async onLoadFile(file: TFile): Promise<void> {
    const token = ++this.loadToken;
    const data = await this.app.vault.readBinary(file);
    if (token !== this.loadToken || !this.viewer) return;
    try {
      await this.viewer.load(new Uint8Array(data));
    } catch (e) {
      console.error("PDF Nice: could not open", file.path, e);
      new Notice(`PDF Nice: could not open ${file.name}: ${(e as Error).message}`);
      return;
    }
    if (token === this.loadToken) this.refreshHighlights();
  }

  override async onUnloadFile(): Promise<void> {
    this.loadToken++;
    this.viewer?.closeDocument();
  }

  /** Reloads the document after the file changed on disk, keeping the page. */
  async reload(): Promise<void> {
    if (!this.file || !this.viewer) return;
    const page = this.viewer.currentPage;
    await this.onLoadFile(this.file);
    this.viewer?.scrollToPage(page);
  }

  // Obsidian passes link subpaths here when a link to this file is opened.
  override setEphemeralState(state: unknown): void {
    super.setEphemeralState(state);
    const subpath = (state as { subpath?: unknown } | null)?.subpath;
    if (typeof subpath === "string" && subpath) this.navigate(subpath);
  }

  override getEphemeralState(): Record<string, unknown> {
    const state = super.getEphemeralState();
    if (this.viewer?.pageCount) state.subpath = `#page=${this.viewer.currentPage}`;
    return state;
  }

  navigate(subpath: string): void {
    const sp = parseSubpath(subpath);
    const flash = sp.selection && this.plugin.settings.flashDuration > 0;
    void this.viewer?.navigate(sp, {
      flashColor: flash ? this.plugin.colorCss(sp.color) : undefined,
      flashDuration: this.plugin.settings.flashDuration,
    });
  }

  // ------------------------------------------------------------ appearance

  applyAppearance(): void {
    const el = this.viewer?.el;
    if (!el) return;
    el.style.setProperty("--pdfnice-highlight-opacity", String(this.plugin.settings.highlightOpacity));
    el.toggleClass("pdfnice-invert", this.plugin.settings.invertInDarkMode && document.body.hasClass("theme-dark"));
    this.renderColorButtons();
  }

  private buildToolbarExtras(): void {
    const extra = this.viewer?.toolbarExtraEl;
    if (!extra) return;
    extra.empty();
    extra.createDiv({ cls: "pdfnice-palette" });
    const copy = extra.createEl("button", { cls: "pdfnice-btn clickable-icon", attr: { "aria-label": "Copy link to selection" } });
    setIcon(copy, "link");
    copy.addEventListener("click", () => this.copySelection());
  }

  private renderColorButtons(): void {
    const paletteEl = this.viewer?.toolbarExtraEl.querySelector<HTMLElement>(".pdfnice-palette");
    if (!paletteEl) return;
    paletteEl.empty();
    this.colorButtons.clear();
    for (const color of this.plugin.settings.palette) {
      const b = paletteEl.createEl("button", {
        cls: "pdfnice-color",
        attr: { "aria-label": `Copy link with ${color.name}` },
      });
      b.style.setProperty("--pdfnice-color", color.hex);
      b.toggleClass("is-active", color.name === this.plugin.activeColorName);
      b.addEventListener("click", () => {
        this.plugin.activeColorName = color.name;
        this.plugin.refreshAppearance();
        // A click with text selected copies right away.
        if (this.viewer?.getSelectionInfo()) this.copySelection(color);
      });
      this.colorButtons.set(color.name, b);
    }
  }

  // ------------------------------------------------------------ highlights

  refreshHighlights(): void {
    if (!this.viewer || !this.file) return;
    const map = this.plugin.settings.showBacklinkHighlights
      ? collectBacklinkHighlights(this.app, this.file, (c) => this.plugin.colorCss(c))
      : new Map<number, HighlightSpec[]>();
    this.viewer.setHighlights(map);
  }

  private async openBacklink(h: HighlightSpec, evt: MouseEvent): Promise<void> {
    const data = h.data as BacklinkData | undefined;
    if (!data) return;
    const file = this.app.vault.getFileByPath(data.sourcePath);
    if (!file) return;
    // Open next to the PDF, never in place of it.
    const leaf = Keymap.isModEvent(evt)
      ? this.app.workspace.getLeaf("tab")
      : (this.app.workspace.getLeavesOfType("markdown").find((l) => l !== this.leaf) ??
        this.app.workspace.getLeaf("split"));
    await leaf.openFile(file, { eState: { line: data.line } });
  }

  private hoverBacklink(h: HighlightSpec, evt: MouseEvent, targetEl: HTMLElement): void {
    const data = h.data as BacklinkData | undefined;
    if (!data) return;
    // Public event of the Page Preview core plugin; it applies the user's own hover settings.
    this.app.workspace.trigger("hover-link", {
      event: evt,
      source: VIEW_TYPE,
      hoverParent: this,
      targetEl,
      linktext: data.sourcePath,
      sourcePath: this.file?.path ?? "",
      state: { scroll: data.line },
    });
  }

  // ------------------------------------------------------------ copying

  private onContextMenu(evt: MouseEvent): void {
    const info = this.viewer?.getSelectionInfo();
    if (!info) return;
    evt.preventDefault();
    const s = this.plugin.settings;
    const active = this.plugin.activeColor();
    const menu = new Menu();
    s.templates.forEach((tpl) => {
      menu.addItem((item) =>
        item
          .setTitle(`Copy as ${tpl.name}`)
          .setIcon("copy")
          .onClick(() => this.copy(info, active, tpl)),
      );
    });
    menu.addSeparator();
    for (const color of s.palette) {
      menu.addItem((item) =>
        item
          .setTitle(`Copy link · ${color.name}`)
          .setIcon("highlighter")
          .onClick(() => this.copy(info, color, this.plugin.defaultTemplate())),
      );
    }
    menu.showAtMouseEvent(evt);
  }

  /** Copies the current selection with the default template. Returns false if nothing is selected. */
  copySelection(color: PaletteColor | null = this.plugin.activeColor()): boolean {
    const info = this.viewer?.getSelectionInfo();
    if (!info) {
      new Notice("Select some text in the PDF first.");
      return false;
    }
    void this.copy(info, color, this.plugin.defaultTemplate());
    return true;
  }

  async copy(info: SelectionInfo, color: PaletteColor | null, template: CopyTemplate): Promise<void> {
    const file = this.file;
    const viewer = this.viewer;
    if (!file || !viewer) return;
    const s = this.plugin.settings;

    const colorValue = color ? colorLinkValue(color) : undefined;
    const subpath = formatSubpath({ page: info.page, selection: info.selection, color: colorValue });
    const { beginIndex, beginOffset, endIndex, endOffset } = info.selection;
    const vars: TemplateVars = {
      text: normalizeText(info.text, { joinHyphenatedWords: s.joinHyphenatedWords }),
      page: info.page,
      pageLabel: viewer.getPageLabel(info.page),
      pageCount: viewer.pageCount,
      color: colorValue,
      colorName: color?.name,
      selection: `${beginIndex},${beginOffset},${endIndex},${endOffset}`,
      "file.basename": file.basename,
      "file.name": file.name,
      "file.path": file.path,
    };
    const display = renderTemplate(s.displayTemplate, vars);
    const sourcePath = this.plugin.lastMarkdownPath();
    const plain = (alias?: string) =>
      this.app.fileManager.generateMarkdownLink(file, sourcePath, subpath, alias).replace(/^!/, "");
    vars.display = display;
    vars.link = plain();
    vars.linkWithDisplay = plain(display);
    vars.embed = "!" + vars.link;

    await navigator.clipboard.writeText(renderTemplate(template.template, vars));
    new Notice(`Copied ${template.name.toLowerCase()} to clipboard`);
  }
}
