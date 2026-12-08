/**
 * Our own copy of pdf.js (not Obsidian's). The worker source is inlined into the
 * bundle and started from a Blob URL, so the plugin is a single main.js file and
 * loads nothing at runtime.
 *
 * The "legacy" build is used because it supports older Chromium/WebKit, which
 * matters for older Obsidian installs and mobile.
 */
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import workerSource from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw";

export { pdfjs };

let worker: Worker | null = null;
let workerUrl: string | null = null;

export function ensureWorker(): void {
  if (worker) return;
  workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  worker = new Worker(workerUrl, { type: "module", name: "pdf-nice-pdfjs" });
  pdfjs.GlobalWorkerOptions.workerPort = worker;
}

/** Stops the worker. Call when nothing uses pdf.js any more (plugin unload). */
export function disposeWorker(): void {
  worker?.terminate();
  worker = null;
  if (workerUrl) URL.revokeObjectURL(workerUrl);
  workerUrl = null;
  pdfjs.GlobalWorkerOptions.workerPort = null;
}
