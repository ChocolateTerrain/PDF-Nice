/**
 * The ONLY place that touches Obsidian internals (anything not in obsidian.d.ts).
 *
 * Each function first tries the public API, then the internal one, then a
 * fallback that uses public API only, so an Obsidian update can at worst make
 * the plugin fall back, never break.
 */
import { type OpenViewState, type Plugin, type TFile, WorkspaceLeaf } from "obsidian";

/** View type of Obsidian's built-in PDF viewer. */
export const CORE_PDF_VIEW_TYPE = "pdf";

interface ViewRegistryLike {
  registerExtensions(exts: string[], viewType: string): void;
  unregisterExtensions(exts: string[]): void;
}

function viewRegistry(plugin: Plugin): ViewRegistryLike | null {
  const vr = (plugin.app as unknown as { viewRegistry?: Partial<ViewRegistryLike> }).viewRegistry;
  return typeof vr?.registerExtensions === "function" && typeof vr.unregisterExtensions === "function"
    ? (vr as ViewRegistryLike)
    : null;
}

/**
 * Makes .pdf files open in `viewType`. Obsidian's core PDF view owns the
 * extension, and the public registerExtensions() refuses to take it over, hence
 * the fallbacks. Restores the core viewer on unload.
 *
 * @returns how the extension was claimed, for diagnostics.
 */
export function claimPdfExtension(plugin: Plugin, viewType: string): "public" | "registry" | "leaf-swap" {
  // 1. Public API (works if Obsidian ever allows replacing an extension's view).
  try {
    plugin.registerExtensions(["pdf"], viewType);
    return "public";
  } catch {
    // Expected while the core PDF view owns "pdf".
  }

  // 2. Internal view registry: unregister the core mapping, register ours, restore on unload.
  const vr = viewRegistry(plugin);
  if (vr) {
    try {
      vr.unregisterExtensions(["pdf"]);
      vr.registerExtensions(["pdf"], viewType);
      plugin.register(() => {
        try {
          vr.unregisterExtensions(["pdf"]);
          vr.registerExtensions(["pdf"], CORE_PDF_VIEW_TYPE);
        } catch (e) {
          console.error("PDF Nice: could not restore the core PDF viewer", e);
        }
      });
      return "registry";
    } catch (e) {
      console.warn("PDF Nice: view registry changed, falling back to leaf swapping", e);
      try {
        vr.registerExtensions(["pdf"], CORE_PDF_VIEW_TYPE);
      } catch {
        // Core mapping still in place.
      }
    }
  }

  // 3. Public API only: whenever a core PDF view appears, switch the leaf to ours.
  const swap = () => {
    for (const leaf of plugin.app.workspace.getLeavesOfType(CORE_PDF_VIEW_TYPE)) {
      if (keepCoreViewer.has(leaf)) continue;
      void leaf.setViewState({ ...leaf.getViewState(), type: viewType });
    }
  };
  plugin.registerEvent(plugin.app.workspace.on("layout-change", swap));
  plugin.app.workspace.onLayoutReady(swap);
  return "leaf-swap";
}

/** Leaves the user deliberately switched to the core viewer; the leaf-swap fallback leaves them alone. */
export const keepCoreViewer = new WeakSet<WorkspaceLeaf>();

/**
 * When a PDF that is already open in a tab is opened again (e.g. by clicking a
 * link in a note), show that tab and scroll it to the link target instead of
 * opening the PDF a second time.
 *
 * Obsidian has no public hook for this, so this wraps the public method
 * WorkspaceLeaf.openFile (that method itself is documented API; the wrapper
 * passes everything else through unchanged and is removed on unload).
 */
export function reuseOpenPdfTabs(plugin: Plugin, viewType: string, isEnabled: () => boolean): void {
  const proto = WorkspaceLeaf.prototype as { openFile: WorkspaceLeaf["openFile"] };
  const original = proto.openFile;
  if (typeof original !== "function") return;
  let active = true;
  const { workspace } = plugin.app;

  /** Leaves in the workspace (tabs, sidebars, pop-out windows), not hover previews. */
  const inWorkspace = (leaf: WorkspaceLeaf) => {
    let found = false;
    workspace.iterateAllLeaves((l) => {
      if (l === leaf) found = true;
    });
    return found;
  };

  const patched = async function (this: WorkspaceLeaf, file: TFile, openState?: OpenViewState): Promise<void> {
    if (active && isEnabled() && file?.extension === "pdf" && inWorkspace(this)) {
      const existing = workspace
        .getLeavesOfType(viewType)
        .find((l) => l !== this && (l.view as { file?: TFile | null }).file?.path === file.path);
      if (existing) {
        await workspace.revealLeaf(existing);
        const subpath = (openState?.eState as { subpath?: unknown } | undefined)?.subpath;
        if (typeof subpath === "string" && subpath) existing.view.setEphemeralState({ subpath });
        // A tab opened just for this link (Ctrl/Cmd-click) would stay empty.
        if (this.view.getViewType() === "empty") this.detach();
        return;
      }
    }
    return original.call(this, file, openState);
  };

  proto.openFile = patched;
  plugin.register(() => {
    active = false;
    // Restore only if no other plugin wrapped it after us; otherwise our wrapper stays as a pass-through.
    if (proto.openFile === patched) proto.openFile = original;
  });
}
