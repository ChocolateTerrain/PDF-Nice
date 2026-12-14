import { FileView, Keymap, Menu, Notice, type TFile, type WorkspaceLeaf, setIcon } from "obsidian";
import { colorLinkValue, type PaletteColor } from "../core/colors";
import { setLinkColor } from "../core/linkEdit";
import { formatSubpath, parseSubpath } from "../core/subpath";
import { normalizeText, renderTemplate, type TemplateVars } from "../core/text";
import type PdfNicePlugin from "../main";
import { PdfViewer, type HighlightSpec, type SelectionInfo } from "../viewer/PdfViewer";
import { collectBacklinkHighlights, type BacklinkData } from "./backlinks";
import { type CopyTemplate, displayTemplateOf, LINK_DISPLAY_LABELS, type LinkDisplay } from "./settings";

export const VIEW_TYPE = "pdf-nice";

/** What a link points at: a page, optionally a selection on it. */
type LinkTarget = Omit<SelectionInfo, "selection"> & { selection?: SelectionInfo["selection"] };

const selectionKey = (i: SelectionInfo) => JSON.stringify([i.page, i.endPage, i.selection]);

export class PdfNiceView extends FileView {
  viewer: PdfViewer | null = null;
  private loadToken = 0;
  private templateSelect: HTMLSelectElement | null = null;
  private displaySelect: HTMLSelectElement | null = null;
  private autoCopyButton: HTMLButtonElement | null = null;
  /** The selection auto-copy last copied, and with which color/template. */
  private lastAutoCopy = "";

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
      onSelectionEnd: (info) => this.onSelectionEnd(info),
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

  // ------------------------------------------------------------ toolbar & appearance

  applyAppearance(): void {
    const el = this.viewer?.el;
    if (!el) return;
    const s = this.plugin.settings;
    el.style.setProperty("--pdfnice-highlight-opacity", String(s.highlightOpacity));
    el.toggleClass("pdfnice-invert", s.invertInDarkMode && document.body.hasClass("theme-dark"));
    this.renderColorButtons();

    if (this.templateSelect) {
      this.templateSelect.empty();
      s.templates.forEach((t, i) => this.templateSelect!.createEl("option", { text: t.name, value: String(i) }));
      this.templateSelect.value = String(s.defaultTemplateIndex);
    }
    if (this.displaySelect) this.displaySelect.value = s.linkDisplay;
    this.autoCopyButton?.toggleClass("is-active", s.autoCopy);
    this.autoCopyButton?.setAttribute("aria-pressed", String(s.autoCopy));
  }

  private buildToolbarExtras(): void {
    const extra = this.viewer?.toolbarExtraEl;
    if (!extra) return;
    extra.empty();
    extra.createDiv({ cls: "pdfnice-palette" });

    // Global copy format, shared with settings (the starred template).
    this.templateSelect = extra.createEl("select", {
      cls: "dropdown pdfnice-template-select",
      attr: { "aria-label": "Copy format" },
    });
    this.templateSelect.addEventListener("change", async () => {
      this.plugin.settings.defaultTemplateIndex = Number(this.templateSelect!.value);
      await this.plugin.saveSettings();
      this.recopyForAutoCopy();
    });

    // Link text: p.3 / Name, p.3 / Name / Custom (from settings).
    this.displaySelect = extra.createEl("select", {
      cls: "dropdown pdfnice-template-select",
      attr: { "aria-label": "Link text" },
    });
    for (const [k, label] of Object.entries(LINK_DISPLAY_LABELS)) this.displaySelect.createEl("option", { text: label, value: k });
    this.displaySelect.addEventListener("change", async () => {
      this.plugin.settings.linkDisplay = this.displaySelect!.value as LinkDisplay;
      await this.plugin.saveSettings();
      this.recopyForAutoCopy();
    });

    this.autoCopyButton = extra.createEl("button", {
      cls: "pdfnice-btn clickable-icon pdfnice-autocopy",
      attr: { "aria-label": "Auto-copy selections" },
    });
    setIcon(this.autoCopyButton, "clipboard-copy");
    this.autoCopyButton.addEventListener("click", () => void this.plugin.toggleAutoCopy());

    const copy = extra.createEl("button", { cls: "pdfnice-btn clickable-icon", attr: { "aria-label": "Copy link to selection" } });
    setIcon(copy, "link");
    copy.addEventListener("click", () => this.copySelection());
  }

  private renderColorButtons(): void {
    const paletteEl = this.viewer?.toolbarExtraEl.querySelector<HTMLElement>(".pdfnice-palette");
    if (!paletteEl) return;
    paletteEl.empty();
    for (const color of this.plugin.settings.palette) {
      const b = paletteEl.createEl("button", {
        cls: "pdfnice-color",
        attr: { "aria-label": `${color.name} (right-click to edit)` },
      });
      b.addEventListener("contextmenu", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const menu = new Menu();
        menu.addItem((i) => i.setTitle(`Edit “${color.name}”…`).setIcon("pencil").onClick(() => this.plugin.editColor(color)));
        menu.addItem((i) => i.setTitle("Add color…").setIcon("plus").onClick(() => this.plugin.editColor(null)));
        menu.showAtMouseEvent(evt);
      });
      b.style.setProperty("--pdfnice-color", color.hex);
      b.toggleClass("is-active", color.name === this.plugin.activeColorName);
      b.addEventListener("click", () => {
        this.plugin.activeColorName = color.name;
        this.plugin.refreshAppearance();
        // With text selected, copy again in the new color (this is also how
        // auto-copy follows the color you pick).
        if (this.viewer?.currentSelection()) this.copySelection(color);
      });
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
    const eState = { line: data.line };

    // The note is already open (e.g. side by side with the PDF): go there.
    if (this.plugin.settings.reuseOpenTabs && !Keymap.isModEvent(evt)) {
      const open = this.app.workspace
        .getLeavesOfType("markdown")
        .find((l) => (l.view as { file?: TFile | null }).file?.path === file.path);
      if (open) {
        await this.app.workspace.revealLeaf(open);
        open.view.setEphemeralState(eState);
        return;
      }
    }

    // Otherwise open it next to the PDF, never in place of it.
    const leaf = Keymap.isModEvent(evt)
      ? this.app.workspace.getLeaf("tab")
      : (this.app.workspace.getLeavesOfType("markdown").find((l) => l !== this.leaf) ??
        this.app.workspace.getLeaf("split"));
    await leaf.openFile(file, { eState });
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

  /** Changes the color of a highlight by rewriting its link in the note. */
  private async recolorBacklink(data: BacklinkData, color: PaletteColor): Promise<void> {
    const file = this.app.vault.getFileByPath(data.sourcePath);
    if (!file) return;
    let ok = false;
    await this.app.vault.process(file, (text) => {
      const updated = setLinkColor(text, data.start, data.end, colorLinkValue(color));
      ok = updated !== null;
      return updated ?? text;
    });
    if (!ok) new Notice("Could not find the link in the note any more. Try again in a moment.");
    // The metadata cache update refreshes the highlights.
  }

  // ------------------------------------------------------------ context menu

  private onContextMenu(evt: MouseEvent): void {
    const highlight = this.viewer?.highlightAt(evt);
    const data = highlight?.data as BacklinkData | undefined;
    // A highlight under the pointer wins over a selection that is only kept visible.
    const live = this.viewer?.getSelectionInfo();
    if (!live && highlight && data) {
      evt.preventDefault();
      this.highlightMenu(highlight, data).showAtMouseEvent(evt);
      return;
    }
    const info = live ?? this.viewer?.currentSelection();
    if (info) {
      evt.preventDefault();
      this.selectionMenu(info).showAtMouseEvent(evt);
    }
  }

  private selectionMenu(info: SelectionInfo): Menu {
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
    menu.addItem((item) =>
      item
        .setTitle("Insert into last note")
        .setIcon("file-input")
        .onClick(() => this.insertIntoLastNote(info, active, this.plugin.defaultTemplate())),
    );
    menu.addSeparator();
    for (const color of s.palette) {
      menu.addItem((item) =>
        item
          .setTitle(`Copy link · ${color.name}`)
          .setIcon("highlighter")
          .onClick(() => this.copy(info, color, this.plugin.defaultTemplate())),
      );
    }
    return menu;
  }

  private highlightMenu(h: HighlightSpec, data: BacklinkData): Menu {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(`Open ${data.sourcePath.replace(/\.md$/, "")}`)
        .setIcon("file-text")
        .onClick((evt) => this.openBacklink(h, evt as MouseEvent)),
    );
    menu.addSeparator();
    for (const color of this.plugin.settings.palette) {
      const current = data.color?.toLowerCase() === colorLinkValue(color);
      menu.addItem((item) =>
        item
          .setTitle(`Change color to ${color.name}`)
          .setIcon(current ? "check" : "palette")
          .setDisabled(current)
          .onClick(() => this.recolorBacklink(data, color)),
      );
    }
    return menu;
  }

  // ------------------------------------------------------------ copying

  private onSelectionEnd(info: SelectionInfo): void {
    if (!this.plugin.settings.autoCopy) return;
    const key = this.autoCopyKey(info);
    if (key === this.lastAutoCopy) return; // e.g. a click inside an existing selection
    this.lastAutoCopy = key;
    void this.copy(info, this.plugin.activeColor(), this.plugin.defaultTemplate(), true);
  }

  private autoCopyKey(info: SelectionInfo): string {
    return selectionKey(info) + this.plugin.activeColorName + this.plugin.settings.defaultTemplateIndex;
  }

  /** After the copy format changes, auto-copy copies the current selection again. */
  private recopyForAutoCopy(): void {
    if (!this.plugin.settings.autoCopy) return;
    const info = this.viewer?.currentSelection();
    if (info) this.onSelectionEnd(info);
  }

  /** Copies the current selection with the default template. Returns false if nothing is selected. */
  copySelection(color: PaletteColor | null = this.plugin.activeColor(), template = this.plugin.defaultTemplate()): boolean {
    const info = this.viewer?.currentSelection();
    if (!info) {
      new Notice("Select some text in the PDF first.");
      return false;
    }
    this.lastAutoCopy = this.autoCopyKey(info);
    void this.copy(info, color, template);
    return true;
  }

  /** Copies a link to the page in view (no selection), with the current link text. */
  async copyPageLink(): Promise<void> {
    const viewer = this.viewer;
    if (!viewer?.pageCount) return;
    const text = this.format({ page: viewer.currentPage, text: "" }, null, { name: "Page link", template: "{{linkWithDisplay}}" }, this.plugin.lastMarkdownPath());
    if (text === null) return;
    await navigator.clipboard.writeText(text);
    new Notice(`Copied link to page ${viewer.getPageLabel(viewer.currentPage)}`);
  }

  /** Inserts the current selection at the cursor of the most recently used note. */
  insertSelectionIntoLastNote(template = this.plugin.defaultTemplate()): boolean {
    const info = this.viewer?.currentSelection();
    if (!info) {
      new Notice("Select some text in the PDF first.");
      return false;
    }
    this.insertIntoLastNote(info, this.plugin.activeColor(), template);
    return true;
  }

  private insertIntoLastNote(info: SelectionInfo, color: PaletteColor | null, template: CopyTemplate): void {
    const target = this.plugin.lastMarkdownView();
    if (!target) {
      new Notice("Open a note first; the quote goes where its cursor is.");
      return;
    }
    const text = this.format(info, color, template, target.file?.path ?? "");
    if (text === null) return;
    target.editor.replaceSelection(text);
    new Notice(`Inserted into ${target.file?.basename ?? "note"}`);
  }

  async copy(info: SelectionInfo, color: PaletteColor | null, template: CopyTemplate, auto = false): Promise<void> {
    const text = this.format(info, color, template, this.plugin.lastMarkdownPath());
    if (text === null) return;
    await navigator.clipboard.writeText(text);
    const what = color ? `${template.name.toLowerCase()} · ${color.name}` : template.name.toLowerCase();
    new Notice(auto ? `Auto-copied ${what}` : `Copied ${what}`, auto ? 1500 : undefined);
  }

  /** Renders a selection with a template. `sourcePath` is the note the text will go into. */
  private format(info: LinkTarget, color: PaletteColor | null, template: CopyTemplate, sourcePath: string): string | null {
    const file = this.file;
    const viewer = this.viewer;
    if (!file || !viewer) return null;
    const s = this.plugin.settings;

    const colorValue = color ? colorLinkValue(color) : undefined;
    const subpath = formatSubpath({
      page: info.page,
      selection: info.selection,
      endPage: info.endPage,
      color: colorValue,
    });
    const sel = info.selection;
    const pageLabel = info.endPage
      ? `${viewer.getPageLabel(info.page)}–${viewer.getPageLabel(info.endPage)}`
      : viewer.getPageLabel(info.page);
    const vars: TemplateVars = {
      text: normalizeText(info.text, { joinHyphenatedWords: s.joinHyphenatedWords }),
      page: info.page,
      endPage: info.endPage ?? info.page,
      pageLabel,
      pageCount: viewer.pageCount,
      color: colorValue,
      colorName: color?.name,
      selection: sel ? `${sel.beginIndex},${sel.beginOffset},${sel.endIndex},${sel.endOffset}` : undefined,
      "file.basename": file.basename,
      "file.name": file.name,
      "file.path": file.path,
    };
    const display = renderTemplate(displayTemplateOf(s), vars);
    const plain = (alias?: string) =>
      this.app.fileManager.generateMarkdownLink(file, sourcePath, subpath, alias).replace(/^!/, "");
    vars.display = display;
    vars.link = plain();
    vars.linkWithDisplay = plain(display);
    vars.embed = "!" + vars.link;
    return renderTemplate(template.template, vars);
  }
}
