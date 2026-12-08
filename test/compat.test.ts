import { beforeEach, describe, expect, it, vi } from "vitest";

// Minimal stand-in for Obsidian's WorkspaceLeaf: records what the original openFile did.
const opened: string[] = [];
vi.mock("obsidian", () => {
  class WorkspaceLeaf {
    view: { file?: { path: string } | null; getViewType(): string; setEphemeralState?(s: unknown): void };
    detached = false;
    constructor(view: WorkspaceLeaf["view"]) {
      this.view = view;
    }
    async openFile(file: { path: string }): Promise<void> {
      opened.push(file.path);
    }
    detach(): void {
      this.detached = true;
    }
  }
  return { WorkspaceLeaf };
});

const { WorkspaceLeaf } = (await import("obsidian")) as unknown as {
  WorkspaceLeaf: new (view: unknown) => {
    view: { file?: { path: string } | null; getViewType(): string; setEphemeralState?(s: unknown): void };
    detached: boolean;
    openFile(file: unknown, state?: unknown): Promise<void>;
  };
};
const { reuseOpenPdfTabs } = await import("../src/obsidian/compat");

const pdf = { path: "papers/a.pdf", extension: "pdf" };

function setup(enabled = true) {
  const states: unknown[] = [];
  const pdfLeaf = new WorkspaceLeaf({
    file: pdf,
    getViewType: () => "pdf-nice",
    setEphemeralState: (s: unknown) => states.push(s),
  });
  const noteLeaf = new WorkspaceLeaf({ file: { path: "note.md" }, getViewType: () => "markdown" });
  const emptyLeaf = new WorkspaceLeaf({ file: null, getViewType: () => "empty" });
  const hoverLeaf = new WorkspaceLeaf({ file: null, getViewType: () => "empty" }); // not in the workspace
  const revealed: unknown[] = [];
  const cleanups: (() => void)[] = [];
  const plugin = {
    app: {
      workspace: {
        iterateAllLeaves: (cb: (l: unknown) => void) => [pdfLeaf, noteLeaf, emptyLeaf].forEach(cb),
        getLeavesOfType: (t: string) => (t === "pdf-nice" ? [pdfLeaf] : []),
        revealLeaf: async (l: unknown) => void revealed.push(l),
      },
    },
    register: (fn: () => void) => cleanups.push(fn),
  };
  reuseOpenPdfTabs(plugin as never, "pdf-nice", () => enabled);
  return { pdfLeaf, noteLeaf, emptyLeaf, hoverLeaf, revealed, states, unload: () => cleanups.forEach((f) => f()) };
}

describe("reuse open PDF tabs", () => {
  let env: ReturnType<typeof setup>;
  beforeEach(() => {
    opened.length = 0;
  });

  it("clicking a link in a note goes to the open PDF tab and its target", async () => {
    env = setup();
    await env.noteLeaf.openFile(pdf, { eState: { subpath: "#page=3&selection=1,0,2,4" } });
    expect(opened).toEqual([]); // the note stays open
    expect(env.revealed).toEqual([env.pdfLeaf]);
    expect(env.states).toEqual([{ subpath: "#page=3&selection=1,0,2,4" }]);
    env.unload();
  });

  it("closes the empty tab a Ctrl/Cmd-click created", async () => {
    env = setup();
    await env.emptyLeaf.openFile(pdf, { eState: { subpath: "#page=2" } });
    expect(env.emptyLeaf.detached).toBe(true);
    expect(env.revealed).toEqual([env.pdfLeaf]);
    env.unload();
  });

  it("opens normally when the PDF is not open, for other files, in hover previews, or when off", async () => {
    env = setup();
    await env.noteLeaf.openFile({ path: "b.pdf", extension: "pdf" });
    await env.noteLeaf.openFile({ path: "other.md", extension: "md" });
    await env.hoverLeaf.openFile(pdf, { eState: { subpath: "#page=1" } });
    expect(opened).toEqual(["b.pdf", "other.md", "papers/a.pdf"]);
    env.unload();

    env = setup(false);
    await env.noteLeaf.openFile(pdf);
    expect(opened.at(-1)).toBe("papers/a.pdf");
    env.unload();
  });

  it("restores the original method on unload", async () => {
    const before = WorkspaceLeaf.prototype.openFile;
    env = setup();
    expect(WorkspaceLeaf.prototype.openFile).not.toBe(before);
    env.unload();
    expect(WorkspaceLeaf.prototype.openFile).toBe(before);
  });
});
