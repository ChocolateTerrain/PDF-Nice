import { type App, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_PALETTE, type PaletteColor } from "../core/colors";
import type PdfNicePlugin from "../main";

export interface CopyTemplate {
  name: string;
  template: string;
}

export interface PdfNiceSettings {
  palette: PaletteColor[];
  /** Palette name used when copying without choosing a color, and for links without a color. */
  defaultColorName: string;
  highlightOpacity: number;
  /** Display text of generated links. */
  displayTemplate: string;
  templates: CopyTemplate[];
  defaultTemplateIndex: number;
  /** Copy every text selection right away, with the default template and the active color. */
  autoCopy: boolean;
  joinHyphenatedWords: boolean;
  showBacklinkHighlights: boolean;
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
  flashDuration: 2000,
  invertInDarkMode: false,
};

export function mergeSettings(saved: Partial<PdfNiceSettings> | null): PdfNiceSettings {
  const s = { ...structuredClone(DEFAULT_SETTINGS), ...(saved ?? {}) };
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
    new Setting(containerEl).addButton((b) =>
      b.setButtonText("Add color").onClick(async () => {
        s.palette.push({ name: `Color ${s.palette.length + 1}`, hex: "#4caf50" });
        await this.save(true);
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
      .setName("Link display text")
      .setDesc("Used by {{linkWithDisplay}}.")
      .addText((t) =>
        t.setValue(s.displayTemplate).onChange(async (v) => {
          s.displayTemplate = v;
          await this.save();
        }),
      );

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
