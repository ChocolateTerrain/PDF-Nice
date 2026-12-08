import { type App, Modal, Setting } from "obsidian";
import type { PaletteColor } from "../core/colors";

/** Edit (or create) one palette color: name and color, with optional delete. */
export class ColorModal extends Modal {
  private readonly draft: PaletteColor;

  constructor(
    app: App,
    private readonly original: PaletteColor | null,
    private readonly onSave: (color: PaletteColor) => void,
    private readonly onDelete?: () => void,
  ) {
    super(app);
    this.draft = original ? { ...original } : { name: "", hex: "#4caf50" };
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle(this.original ? `Edit color “${this.original.name}”` : "New color");

    new Setting(contentEl)
      .setName("Name")
      .setDesc("Links store the name (color=…). Links that use an old name fall back to the default color.")
      .addText((t) => {
        t.setValue(this.draft.name).onChange((v) => (this.draft.name = v.trim()));
        window.setTimeout(() => t.inputEl.focus(), 0);
      });

    new Setting(contentEl)
      .setName("Color")
      .addColorPicker((c) => c.setValue(this.draft.hex).onChange((v) => (this.draft.hex = v)));

    const buttons = new Setting(contentEl);
    if (this.onDelete) {
      buttons.addButton((b) =>
        b
          .setButtonText("Delete")
          .setWarning()
          .onClick(() => {
            this.onDelete!();
            this.close();
          }),
      );
    }
    buttons.addButton((b) =>
      b
        .setButtonText("Save")
        .setCta()
        .onClick(() => {
          if (!this.draft.name) return;
          this.onSave({ ...this.draft });
          this.close();
        }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
