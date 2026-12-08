/**
 * The ONLY place that touches Obsidian internals (anything not in obsidian.d.ts).
 *
 * Each function first tries the public API, then the internal one, then a
 * fallback that uses public API only, so an Obsidian update can at worst make
 * the plugin fall back, never break.
 */
import type { Plugin, WorkspaceLeaf } from "obsidian";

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
