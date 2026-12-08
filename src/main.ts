import { MarkdownView, Notice, Plugin, TFile, debounce } from "obsidian";
import { mergePalette, paletteFromPdfPlus, resolveColor, rgbToCss, type PaletteColor } from "./core/colors";
import { ColorModal } from "./obsidian/ColorModal";
import { CORE_PDF_VIEW_TYPE, claimPdfExtension, keepCoreViewer, reuseOpenPdfTabs } from "./obsidian/compat";
import { PdfNiceView, VIEW_TYPE } from "./obsidian/PdfNiceView";
import { type CopyTemplate, mergeSettings, PdfNiceSettingTab, type PdfNiceSettings } from "./obsidian/settings";
import { disposeWorker } from "./viewer/pdfjs";

export default class PdfNicePlugin extends Plugin {
  declare settings: PdfNiceSettings;
  /** Color picked in a viewer's toolbar; shared by all open PDFs. */
  activeColorName = "";
  /** The note the user worked in most recently; quotes are inserted there. */
  private lastMarkdown: MarkdownView | null = null;

  override async onload(): Promise<void> {
    const saved = await this.loadData();
    this.settings = mergeSettings(saved);
    // First run: take over the PDF++ palette so custom colors in old links show correctly.
    if (!saved && (await this.importPdfPlusColors()) !== null) {
      console.debug("PDF Nice: imported the PDF++ color palette");
    }
    this.activeColorName = this.settings.defaultColorName;

    this.registerView(VIEW_TYPE, (leaf) => new PdfNiceView(leaf, this));
    const how = claimPdfExtension(this, VIEW_TYPE);
    if (how !== "public") console.debug(`PDF Nice: .pdf handled via ${how}`);
    reuseOpenPdfTabs(this, VIEW_TYPE, () => this.settings.reuseOpenTabs);
    this.registerHoverLinkSource(VIEW_TYPE, { display: "PDF Nice", defaultMod: true });
    this.addSettingTab(new PdfNiceSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      // PDFs that were already open in the core viewer move to ours.
      for (const leaf of this.app.workspace.getLeavesOfType(CORE_PDF_VIEW_TYPE)) {
        void leaf.setViewState({ ...leaf.getViewState(), type: VIEW_TYPE });
      }
    });

    this.addCommand({
      id: "copy-link-to-selection",
      name: "Copy link to selection",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(PdfNiceView);
        if (!view) return false;
        if (!checking) view.copySelection();
        return true;
      },
    });

    this.addCommand({
      id: "insert-selection-into-last-note",
      name: "Insert selection into last note (quote with default template)",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(PdfNiceView);
        if (!view) return false;
        if (!checking) view.insertSelectionIntoLastNote();
        return true;
      },
    });

    this.addCommand({
      id: "copy-link-to-page",
      name: "Copy link to current page",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(PdfNiceView);
        if (!view?.viewer?.pageCount) return false;
        if (!checking) void view.copyPageLink();
        return true;
      },
    });

    this.addCommand({
      id: "toggle-auto-copy",
      name: "Toggle auto-copy",
      callback: () => void this.toggleAutoCopy(),
    });

    this.registerTemplateCommands();

    this.addCommand({
      id: "open-in-core-viewer",
      name: "Open this PDF in Obsidian's built-in viewer",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(PdfNiceView);
        if (!view?.file) return false;
        if (!checking) {
          keepCoreViewer.add(view.leaf);
          void view.leaf.setViewState({ ...view.leaf.getViewState(), type: CORE_PDF_VIEW_TYPE });
        }
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file, _source, leaf) => {
        if (!(file instanceof TFile) || file.extension !== "pdf") return;
        menu.addItem((item) =>
          item
            .setTitle("Open in Obsidian's built-in PDF viewer")
            .setIcon("file-text")
            .onClick(async () => {
              const target = leaf ?? this.app.workspace.getLeaf("tab");
              keepCoreViewer.add(target);
              await target.setViewState({ type: CORE_PDF_VIEW_TYPE, state: { file: file.path } });
            }),
        );
      }),
    );

    // Highlights follow edits to notes.
    const refresh = debounce(() => this.forEachView((v) => v.refreshHighlights()), 400, true);
    this.registerEvent(this.app.metadataCache.on("resolved", refresh));
    this.registerEvent(this.app.metadataCache.on("changed", refresh));

    // Reload when the PDF itself changes (another app, sync).
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && file.extension === "pdf") {
          this.forEachView((v) => v.file === file && void v.reload());
        }
      }),
    );
    this.registerEvent(this.app.workspace.on("css-change", () => this.refreshAppearance()));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf?.view instanceof MarkdownView) this.lastMarkdown = leaf.view;
      }),
    );
  }

  /**
   * One "Copy selection as <template>" command per template, so each can get a
   * hotkey. Command ids use the template's position; names follow renames.
   */
  private registerTemplateCommands(): void {
    this.settings.templates.forEach((tpl, i) => {
      this.addCommand({
        id: `copy-selection-template-${i + 1}`,
        name: `Copy selection as ${tpl.name}`,
        checkCallback: (checking) => {
          const view = this.app.workspace.getActiveViewOfType(PdfNiceView);
          const template = this.settings.templates[i];
          if (!view || !template) return false;
          if (!checking) view.copySelection(this.activeColor(), template);
          return true;
        },
      });
    });
  }

  /**
   * Merges PDF++'s palette (from its data.json in this vault) into ours.
   * Returns how many colors were imported, or null if PDF++ has no settings here.
   */
  async importPdfPlusColors(): Promise<number | null> {
    const path = `${this.app.vault.configDir}/plugins/pdf-plus/data.json`;
    try {
      if (!(await this.app.vault.adapter.exists(path))) return null;
      const colors = paletteFromPdfPlus(JSON.parse(await this.app.vault.adapter.read(path)));
      if (!colors) return null;
      this.settings.palette = mergePalette(this.settings.palette, colors);
      await this.saveSettings();
      return colors.length;
    } catch (e) {
      console.warn("PDF Nice: could not read PDF++ settings", e);
      return null;
    }
  }

  /** Opens the editor for a palette color (or a new one when `color` is null). */
  editColor(color: PaletteColor | null): void {
    const palette = this.settings.palette;
    new ColorModal(
      this.app,
      color,
      async (updated) => {
        const i = color ? palette.indexOf(color) : -1;
        if (i >= 0) {
          if (this.settings.defaultColorName === color!.name) this.settings.defaultColorName = updated.name;
          if (this.activeColorName === color!.name) this.activeColorName = updated.name;
          palette[i] = updated;
        } else {
          palette.push(updated);
          this.activeColorName = updated.name;
        }
        await this.saveSettings();
      },
      color && palette.length > 1
        ? async () => {
            palette.splice(palette.indexOf(color), 1);
            if (this.settings.defaultColorName === color.name) this.settings.defaultColorName = palette[0]!.name;
            await this.saveSettings();
          }
        : undefined,
    ).open();
  }

  async toggleAutoCopy(): Promise<void> {
    this.settings.autoCopy = !this.settings.autoCopy;
    await this.saveSettings();
    new Notice(`Auto-copy ${this.settings.autoCopy ? "on" : "off"}`, 1500);
  }

  /** The most recently used note that is still open. */
  lastMarkdownView(): MarkdownView | null {
    const v = this.lastMarkdown;
    if (v && v.leaf.view === v && this.app.workspace.getLeavesOfType("markdown").includes(v.leaf)) return v;
    const leaf = this.app.workspace.getLeavesOfType("markdown").find((l) => l.view instanceof MarkdownView);
    return (leaf?.view as MarkdownView | undefined) ?? null;
  }

  override onunload(): void {
    // Hand open PDFs back to the core viewer instead of leaving empty tabs.
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      void leaf.setViewState({ ...leaf.getViewState(), type: CORE_PDF_VIEW_TYPE });
    }
    disposeWorker();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    if (!this.settings.palette.some((c) => c.name === this.activeColorName)) {
      this.activeColorName = this.settings.defaultColorName;
    }
    this.registerTemplateCommands();
    this.refreshAppearance();
    this.forEachView((v) => v.refreshHighlights());
  }

  refreshAppearance(): void {
    this.forEachView((v) => v.applyAppearance());
  }

  forEachView(fn: (view: PdfNiceView) => unknown): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof PdfNiceView) fn(leaf.view);
    }
  }

  activeColor(): PaletteColor | null {
    const p = this.settings.palette;
    return p.find((c) => c.name === this.activeColorName) ?? p.find((c) => c.name === this.settings.defaultColorName) ?? null;
  }

  defaultTemplate(): CopyTemplate {
    return this.settings.templates[this.settings.defaultTemplateIndex] ?? this.settings.templates[0]!;
  }

  /** CSS color for a link's `color=` value; links without a valid color use the default color. */
  colorCss(color: string | undefined): string {
    const rgb =
      resolveColor(color, this.settings.palette) ??
      resolveColor(this.settings.defaultColorName, this.settings.palette) ??
      ([255, 208, 0] as const);
    return rgbToCss([rgb[0], rgb[1], rgb[2]]);
  }

  /** The note most recently open, so generated links are relative to where they will likely be pasted. */
  lastMarkdownPath(): string {
    const path = this.lastMarkdownView()?.file?.path;
    if (path) return path;
    return this.app.workspace.getLastOpenFiles().find((p) => p.endsWith(".md")) ?? "";
  }
}
