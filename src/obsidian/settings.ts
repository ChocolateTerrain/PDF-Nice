import { type App, Notice, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_PALETTE, type PaletteColor } from "../core/colors";
import type PdfNicePlugin from "../main";

export interface CopyTemplate {
  name: string;
  template: string;
}

/** What a copied link shows: p.3, "paper, p.3", "paper", or `displayTemplate`. */
export type LinkDisplay = "page" | "name-page" | "name" | "custom";

/** Order here is the order in the toolbar and settings dropdowns. */
export const LINK_DISPLAY_PRESETS: Record<Exclude<LinkDisplay, "custom">, { label: string; template: string }> = {
  page: { label: "Page", template: "p.{{pageLabel}}" },
  name: { label: "File name", template: "{{file.basename}}" },
  "name-page": { label: "Page + file name", template: "{{file.basename}}, p.{{pageLabel}}" },
};

export const LINK_DISPLAY_LABELS: Record<LinkDisplay, string> = {
  page: LINK_DISPLAY_PRESETS.page.label,
  name: LINK_DISPLAY_PRESETS.name.label,
  "name-page": LINK_DISPLAY_PRESETS["name-page"].label,
  custom: "Custom",
};

export function displayTemplateOf(s: PdfNiceSettings): string {
  return s.linkDisplay === "custom" ? s.displayTemplate : LINK_DISPLAY_PRESETS[s.linkDisplay].template;
}

export interface PdfNiceSettings {
  palette: PaletteColor[];
  /** Palette name used when copying without choosing a color, and for links without a color. */
  defaultColorName: string;
  highlightOpacity: number;
  linkDisplay: LinkDisplay;
  /** Display text of generated links when linkDisplay is "custom". */
  displayTemplate: string;
  templates: CopyTemplate[];
  defaultTemplateIndex: number;
  /** Copy every text selection right away, with the default template and the active color. */
  autoCopy: boolean;
  joinHyphenatedWords: boolean;
  showBacklinkHighlights: boolean;
  /** Links to a PDF (or highlights to a note) go to the tab where it is already open. */
  reuseOpenTabs: boolean;
  flashDuration: number;
  invertInDarkMode: boolean;
}

export const TEMPLATE_VARIABLES = [
  "link",
  "linkWithDisplay",
  "embed",
  "display",
  "text",
  "page",
  "pageLabel",
  "pageCount",
  "color",
  "colorName",
  "selection",
  "file.basename",
  "file.name",
  "file.path",
];

export const DEFAULT_SETTINGS: PdfNiceSettings = {
  palette: DEFAULT_PALETTE.map((c) => ({ ...c })),
  defaultColorName: "Yellow",
  highlightOpacity: 0.35,
  linkDisplay: "name-page",
  displayTemplate: "{{file.basename}}, p.{{pageLabel}}",
  templates: [
    { name: "Link", template: "{{linkWithDisplay}}" },
    { name: "Quote", template: "> ({{linkWithDisplay}})\n> {{text}}\n" },
    { name: "Callout", template: "> [!PDF|{{colorName}}] {{linkWithDisplay}}\n> > {{text}}\n> \n> " },
    { name: "Text", template: "{{text}}" },
  ],
  defaultTemplateIndex: 0,
  autoCopy: false,
  joinHyphenatedWords: true,
  showBacklinkHighlights: true,
  reuseOpenTabs: true,
  flashDuration: 2000,
  invertInDarkMode: false,
};

export function mergeSettings(saved: Partial<PdfNiceSettings> | null): PdfNiceSettings {
  const s = { ...structuredClone(DEFAULT_SETTINGS), ...(saved ?? {}) };
  // 0.2 and earlier had only a free-text display template.
  if (saved && !saved.linkDisplay) {
    s.linkDisplay = saved.displayTemplate && saved.displayTemplate !== DEFAULT_SETTINGS.displayTemplate ? "custom" : "name-page";
  }
  if (!s.palette.length) s.palette = structuredClone(DEFAULT_SETTINGS.palette);
  if (!s.templates.length) s.templates = structuredClone(DEFAULT_SETTINGS.templates);
  s.defaultTemplateIndex = Math.min(Math.max(0, s.defaultTemplateIndex), s.templates.length - 1);
  return s;
}

export class PdfNiceSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: PdfNicePlugin,
  ) {
    super(app, plugin);
  }

  private async save(redisplay = false): Promise<void> {
    await this.plugin.saveSettings();
    if (redisplay) this.display();
  }

  override display(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl).setName("Highlights").setHeading();

    new Setting(containerEl)
      .setName("Show highlights for links from notes")
      .setDesc("Text that a note links to is highlighted in the PDF. Click a highlight to open the note.")
      .addToggle((t) =>
        t.setValue(s.showBacklinkHighlights).onChange(async (v) => {
          s.showBacklinkHighlights = v;
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("Reuse open tabs")
      .setDesc(
        "Clicking a link to a PDF goes to the tab where the PDF is already open (e.g. in a side split) " +
          "instead of opening it again. Clicking a highlight likewise goes to its note if that note is open.",
      )
      .addToggle((t) =>
        t.setValue(s.reuseOpenTabs).onChange(async (v) => {
          s.reuseOpenTabs = v;
          await this.save();
        }),
      );

    new Setting(containerEl).setName("Highlight opacity").addSlider((sl) =>
      sl
        .setLimits(0.1, 1, 0.05)
        .setValue(s.highlightOpacity)
        .setDynamicTooltip()
        .onChange(async (v) => {
          s.highlightOpacity = v;
          await this.save();
        }),
    );

    new Setting(containerEl)
      .setName("Link target flash (ms)")
      .setDesc("How long the target text stays highlighted after following a link. 0 turns it off.")
      .addText((t) =>
        t.setValue(String(s.flashDuration)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (Number.isFinite(n) && n >= 0) {
            s.flashDuration = n;
            await this.save();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Invert pages in dark mode")
      .addToggle((t) =>
        t.setValue(s.invertInDarkMode).onChange(async (v) => {
          s.invertInDarkMode = v;
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("Colors")
      .setDesc(
        "Names are what links store (color=yellow). Renaming a color makes existing links with the old name use the default color. " +
          "To recolor one highlight, right-click it in the PDF.",
      )
      .setHeading();

    s.palette.forEach((color, i) => {
      new Setting(containerEl)
        .addText((t) =>
          t.setValue(color.name).onChange(async (v) => {
            const wasDefault = s.defaultColorName === color.name;
            color.name = v.trim();
            if (wasDefault) s.defaultColorName = color.name;
            await this.save();
          }),
        )
        .addColorPicker((c) =>
          c.setValue(color.hex).onChange(async (v) => {
            color.hex = v;
            await this.save();
          }),
        )
        .addExtraButton((b) =>
          b
            .setIcon(s.defaultColorName === color.name ? "star" : "star-off")
            .setTooltip("Default color")
            .onClick(async () => {
              s.defaultColorName = color.name;
              await this.save(true);
            }),
        )
        .addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip("Delete")
            .setDisabled(s.palette.length <= 1)
            .onClick(async () => {
              s.palette.splice(i, 1);
              await this.save(true);
            }),
        );
    });
    new Setting(containerEl)
      .addButton((b) =>
        b.setButtonText("Add color").onClick(async () => {
          s.palette.push({ name: `Color ${s.palette.length + 1}`, hex: "#4caf50" });
          await this.save(true);
        }),
      )
      .addButton((b) =>
        b.setButtonText("Import colors from PDF++").onClick(async () => {
          const n = await this.plugin.importPdfPlusColors();
          new Notice(n === null ? "No PDF++ settings found in this vault." : `Imported ${n} colors from PDF++.`);
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Copying")
      .setDesc(
        "The starred template is used by auto-copy, the link button and the copy command; you can also pick it in the viewer's toolbar. " +
          "Each template has its own command (\"Copy selection as …\"), so you can give it a hotkey under Settings → Hotkeys.",
      )
      .setHeading();

    new Setting(containerEl)
      .setName("Auto-copy")
      .setDesc("Copy text as soon as you select it, with the starred template and the color picked in the toolbar. Also a toggle in the toolbar.")
      .addToggle((t) =>
        t.setValue(s.autoCopy).onChange(async (v) => {
          s.autoCopy = v;
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("Join hyphenated words")
      .setDesc('Turns "exam-" + line break + "ple" into "example" in copied text.')
      .addToggle((t) =>
        t.setValue(s.joinHyphenatedWords).onChange(async (v) => {
          s.joinHyphenatedWords = v;
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("Link text")
      .setDesc("What copied links show ({{linkWithDisplay}}). Also in the viewer's toolbar.")
      .addDropdown((d) => {
        for (const [k, label] of Object.entries(LINK_DISPLAY_LABELS)) d.addOption(k, label);
        d.setValue(s.linkDisplay).onChange(async (v) => {
          s.linkDisplay = v as LinkDisplay;
          await this.save(true);
        });
      });
    if (s.linkDisplay === "custom") {
      new Setting(containerEl)
        .setName("Custom link text")
        .setDesc("Template; e.g. {{file.basename}} p.{{pageLabel}}")
        .addText((t) =>
          t.setValue(s.displayTemplate).onChange(async (v) => {
            s.displayTemplate = v;
            await this.save();
          }),
        );
    }

    const desc = containerEl.createEl("p", { cls: "setting-item-description" });
    desc.setText("Variables: " + TEMPLATE_VARIABLES.map((v) => `{{${v}}}`).join(" "));

    s.templates.forEach((tpl, i) => {
      new Setting(containerEl)
        .setClass("pdfnice-template-setting")
        .addText((t) =>
          t.setValue(tpl.name).onChange(async (v) => {
            tpl.name = v;
            await this.save();
          }),
        )
        .addTextArea((t) =>
          t.setValue(tpl.template).onChange(async (v) => {
            tpl.template = v;
            await this.save();
          }),
        )
        .addExtraButton((b) =>
          b
            .setIcon(s.defaultTemplateIndex === i ? "star" : "star-off")
            .setTooltip("Default template")
            .onClick(async () => {
              s.defaultTemplateIndex = i;
              await this.save(true);
            }),
        )
        .addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip("Delete")
            .setDisabled(s.templates.length <= 1)
            .onClick(async () => {
              s.templates.splice(i, 1);
              s.defaultTemplateIndex = Math.min(s.defaultTemplateIndex, s.templates.length - 1);
              await this.save(true);
            }),
        );
    });
    new Setting(containerEl).addButton((b) =>
      b.setButtonText("Add template").onClick(async () => {
        s.templates.push({ name: "New template", template: "{{linkWithDisplay}}" });
        await this.save(true);
      }),
    );
  }
}
