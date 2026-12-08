// End-to-end check of the standalone viewer in a real Chrome (no Obsidian).
//   npm run test:e2e        (set CHROME_PATH if Chrome is not in the default place)
import esbuild from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { rawPlugin } from "../../scripts/raw-plugin.mjs";
import { makeSamplePdf } from "./make-sample-pdf.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const chrome =
  process.env.CHROME_PATH ??
  {
    win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  }[process.platform] ??
  "/usr/bin/google-chrome";
const screenshotDir = process.env.E2E_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), "pdfnice-e2e-"));

makeSamplePdf(path.join(root, "dev/sample.pdf"));
// Build the harness the same way `npm run dev:web` does.
const ctx = await esbuild.context({
  entryPoints: [path.join(root, "dev/main.ts")],
  outdir: path.join(root, "dev/dist"),
  bundle: true,
  format: "esm",
  target: "es2022",
  plugins: [rawPlugin],
  define: { "import.meta.url": '"file:///"' },
  logLevel: "warning",
});
await ctx.rebuild();
const { port } = await ctx.serve({ servedir: path.join(root, "dev"), port: 0 });

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  // GitHub's Linux runners cannot use Chrome's sandbox.
  args: process.env.CI ? ["--no-sandbox"] : [],
});
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 800 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(`http://127.0.0.1:${port}/?file=/sample.pdf`);
  await page.waitForFunction(() => window.viewer?.pageCount === 3, { timeout: 15000 });
  check("loads 3 pages", true);

  await page.waitForSelector('.pdfnice-page[data-page="1"] .pdfnice-canvas:not(.is-pending)', { timeout: 15000 });
  await page.waitForSelector('.pdfnice-page[data-page="1"] .textLayer [data-idx]', { timeout: 15000 });
  check("renders canvas and text layer", true);

  const nonBlank = await page.evaluate(() => {
    const c = document.querySelector('.pdfnice-page[data-page="1"] .pdfnice-canvas');
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark++;
    return dark;
  });
  check("canvas has drawn text", nonBlank > 100, `${nonBlank} dark pixels`);

  const items = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.pdfnice-page[data-page="1"] .textLayer [data-idx]'), (s) => [
      s.getAttribute("data-idx"),
      s.textContent,
    ]),
  );
  const foxIdx = Number(items.find(([, t]) => t.startsWith("The quick"))?.[0]);
  check("text items are indexed", Number.isInteger(foxIdx), JSON.stringify(items));

  // Select "quick brown fox" with the DOM selection API, as a user's drag would.
  const info = await page.evaluate((idx) => {
    const span = document.querySelector(`.pdfnice-page[data-page="1"] .textLayer [data-idx="${idx}"]`);
    const range = document.createRange();
    range.setStart(span.firstChild, 4);
    range.setEnd(span.firstChild, 19);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return window.viewer.getSelectionInfo();
  }, foxIdx);
  check(
    "selection -> PDF++ indices",
    info?.page === 1 &&
      info.text === "quick brown fox" &&
      info.selection.beginIndex === foxIdx &&
      info.selection.beginOffset === 4 &&
      info.selection.endOffset === 19,
    JSON.stringify(info),
  );

  // Multi-line selection: from mid line 2 to mid line 3 (element boundary on the end side).
  const multi = await page.evaluate((idx) => {
    const a = document.querySelector(`.pdfnice-page[data-page="1"] .textLayer [data-idx="${idx}"]`);
    const spans = Array.from(document.querySelectorAll('.pdfnice-page[data-page="1"] .textLayer [data-idx]'));
    const b = spans.find((s) => s.textContent.startsWith("Pack my"));
    const range = document.createRange();
    range.setStart(a.firstChild, 10);
    range.setEnd(b, 1);
    document.getSelection().removeAllRanges();
    document.getSelection().addRange(range);
    return window.viewer.getSelectionInfo();
  }, foxIdx);
  check("multi-line selection", /^brown fox.*\n?.*Pack my box with five dozen liquor jugs\.$/s.test(multi?.text ?? ""), JSON.stringify(multi?.text));

  // Persistent highlight on page 1.
  await page.evaluate((sel) => {
    document.getSelection().removeAllRanges();
    window.viewer.setHighlights(new Map([[1, [{ id: "h1", selection: sel, color: "rgb(255,0,0)" }]]]));
  }, info.selection);
  const hl = await page.$$eval('.pdfnice-page[data-page="1"] .pdfnice-highlight', (els) =>
    els.map((e) => e.getBoundingClientRect().toJSON()),
  );
  const spanRect = await page.evaluate(
    (idx) => document.querySelector(`.pdfnice-page[data-page="1"] [data-idx="${idx}"]`).getBoundingClientRect().toJSON(),
    foxIdx,
  );
  check(
    "highlight drawn over the selected words",
    hl.length === 1 && hl[0].width > 50 && hl[0].width < spanRect.width && Math.abs(hl[0].top - spanRect.top) < 4,
    JSON.stringify(hl),
  );
  await page.screenshot({ path: path.join(screenshotDir, "1-highlight.png") });

  // Hit test: click on the highlight fires onHighlightClick.
  await page.mouse.click(hl[0].x + hl[0].width / 2, hl[0].y + hl[0].height / 2);
  const clicked = await page.$eval("#out", (e) => e.textContent);
  check("click on highlight", clicked.includes("h1"), clicked);

  // Follow a PDF++ link to page 3.
  await page.evaluate(
    (idx) =>
      window.viewer.navigate(
        { page: 3, selection: { beginIndex: idx, beginOffset: 4, endIndex: idx, endOffset: 19 } },
        { flashColor: "rgb(255,208,0)", flashDuration: 5000 },
      ),
    foxIdx,
  );
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const nav = await page.evaluate(() => ({
    current: window.viewer.currentPage,
    flash: document.querySelectorAll('.pdfnice-page[data-page="3"] .pdfnice-highlight.is-flash').length,
  }));
  check("navigate to page 3 selection", nav.current === 3 && nav.flash === 1, JSON.stringify(nav));
  await page.screenshot({ path: path.join(screenshotDir, "2-navigate.png") });

  // Zoom: page width follows, text layer stays aligned with the canvas.
  const before = await page.$eval('.pdfnice-page[data-page="3"]', (e) => e.offsetWidth);
  await page.evaluate(() => window.viewer.setScale(window.viewer.scale * 2));
  await new Promise((r) => setTimeout(r, 1200));
  const after = await page.evaluate(() => {
    const p = document.querySelector('.pdfnice-page[data-page="3"]');
    const tl = p.querySelector(".textLayer");
    return { width: p.offsetWidth, tlWidth: tl.getBoundingClientRect().width, current: window.viewer.currentPage };
  });
  check(
    "zoom x2",
    Math.abs(after.width / before - 2) < 0.02 && Math.abs(after.tlWidth - after.width) < 2 && after.current === 3,
    JSON.stringify({ before, ...after }),
  );
  await page.screenshot({ path: path.join(screenshotDir, "3-zoom.png") });

  check("no page errors", errors.length === 0, errors.join(" | "));
} finally {
  await browser.close();
  await ctx.dispose();
}

console.log(`\nScreenshots: ${screenshotDir}`);
process.exit(failures.length ? 1 : 0);
