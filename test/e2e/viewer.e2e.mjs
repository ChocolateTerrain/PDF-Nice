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
  const hl = await page.$$eval('.pdfnice-page[data-page="1"] .pdfnice-highlight:not(.is-held)', (els) =>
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

  // Real mouse drag across a page break: from "Line four" on page 1 to "Page 2" on page 2.
  await page.evaluate(() => {
    window.viewer.setScale(0.5);
    window.viewer.scrollToPage(1);
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.pdfnice-page[data-page="2"] .textLayer [data-idx]').length > 0 &&
      document.querySelector('.pdfnice-page[data-page="1"] .textLayer [data-idx]')?.getBoundingClientRect().width > 0,
    { timeout: 10000 },
  );
  await new Promise((r) => setTimeout(r, 500));
  const pts = await page.evaluate(() => {
    const find = (p, prefix) =>
      Array.from(document.querySelectorAll(`.pdfnice-page[data-page="${p}"] .textLayer [data-idx]`)).find((s) =>
        s.textContent.startsWith(prefix),
      ).getBoundingClientRect();
    const a = find(1, "Line four");
    const b = find(2, "Page 2 heading");
    return { ax: a.left + a.width * 0.5, ay: a.top + a.height / 2, bx: b.left + b.width * 0.3, by: b.top + b.height / 2 };
  });
  await page.mouse.move(pts.ax, pts.ay);
  await page.mouse.down();
  await page.mouse.move((pts.ax + pts.bx) / 2, (pts.ay + pts.by) / 2, { steps: 5 });
  await page.mouse.move(pts.bx, pts.by, { steps: 10 });
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 200));
  const cross = await page.$eval("#out", (e) => ({ text: e.textContent, end: e.dataset.selectionEnd }));
  const crossInfo = cross.end ? JSON.parse(cross.end) : null;
  check(
    "drag across a page break -> one link with endpage",
    crossInfo?.page === 1 && crossInfo?.endPage === 2 && /&endpage=2/.test(cross.text) &&
      /select\.\nPage$/.test(crossInfo.text),
    JSON.stringify(crossInfo),
  );

  // Highlighting that selection draws on both pages.
  await page.click("#highlight");
  const perPage = await page.evaluate(() =>
    [1, 2].map((p) => document.querySelectorAll(`.pdfnice-page[data-page="${p}"] .pdfnice-highlight`).length),
  );
  check("cross-page highlight on both pages", perPage[0] >= 1 && perPage[1] >= 1, JSON.stringify(perPage));
  await page.screenshot({ path: path.join(screenshotDir, "4-cross-page.png") });

  // Following a cross-page link flashes both parts.
  await page.evaluate((sub) => window.viewer.navigate(sub, { flashColor: "rgb(255,208,0)", flashDuration: 5000 }), {
    page: crossInfo.page,
    endPage: crossInfo.endPage,
    selection: crossInfo.selection,
  });
  const flashes = await page.evaluate(() =>
    [1, 2].map((p) => document.querySelectorAll(`.pdfnice-page[data-page="${p}"] .pdfnice-highlight.is-flash`).length),
  );
  check("cross-page link flashes both pages", flashes[0] >= 1 && flashes[1] >= 1, JSON.stringify(flashes));

  // Selected text stays marked when focus moves to a text field (stands in for a note).
  const held = () => page.$$eval(".pdfnice-highlight.is-held", (els) => els.length);
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const dragLine = async () => {
    const r = await page.evaluate(() => {
      const s = Array.from(document.querySelectorAll('.pdfnice-page[data-page="1"] [data-idx]')).find((e) =>
        e.textContent.startsWith("Pack my"),
      );
      return s.getBoundingClientRect().toJSON();
    });
    await page.mouse.move(r.x + 3, r.y + r.height / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.width * 0.6, r.y + r.height / 2, { steps: 8 });
    await page.mouse.up();
    await settle();
  };
  const clickEmptySpot = async () => {
    const r = await page.$eval('.pdfnice-page[data-page="1"]', (e) => e.getBoundingClientRect().toJSON());
    await page.mouse.click(r.x + r.width / 2, r.y + r.height * 0.6);
    await settle();
  };
  await page.evaluate(() => {
    window.viewer.setHighlights(new Map());
    window.viewer.setScale(0.8);
    window.viewer.scrollToPage(1);
  });
  await new Promise((r) => setTimeout(r, 800));
  await dragLine();
  const picked = await page.evaluate(() => window.viewer.getSelectionInfo());
  check("no stand-in while really selected", !!picked && (await held()) === 0, JSON.stringify(picked?.text));
  await page.click("#subpath");
  await page.keyboard.type("writing a note");
  await settle();
  const kept = await page.evaluate(() => ({
    live: window.viewer.getSelectionInfo(),
    current: window.viewer.currentSelection(),
    typed: document.querySelector("#subpath").value,
  }));
  check(
    "selection stays marked while typing elsewhere",
    (await held()) === 1 && !kept.live && kept.current?.text === picked.text && kept.typed.includes("writing a note"),
    JSON.stringify(kept.current),
  );
  await page.screenshot({ path: path.join(screenshotDir, "5-kept-selection.png") });

  await page.evaluate(() => window.viewer.setScale(0.7));
  await new Promise((r) => setTimeout(r, 800));
  check("kept selection survives zoom", (await held()) === 1);

  await clickEmptySpot();
  const afterClick = await page.evaluate(() => window.viewer.currentSelection());
  check("click in the PDF clears it", (await held()) === 0 && !afterClick);

  await dragLine();
  await page.evaluate(() => window.viewer.setScale(0.6));
  await new Promise((r) => setTimeout(r, 800));
  const zoomed = await page.evaluate(() => window.viewer.currentSelection()?.text);
  check("real selection survives zoom", (await held()) === 1 && zoomed?.startsWith("Pack"), JSON.stringify(zoomed));

  await page.evaluate(() => {
    const s = window.viewer.currentSelection();
    window.viewer.setHighlights(new Map([[s.page, [{ id: "h2", selection: s.selection, color: "rgb(255,208,0)" }]]]));
  });
  const replaced = await page.$$eval(".pdfnice-highlight:not(.is-flash)", (els) => els.length);
  check("a saved highlight replaces it", (await held()) === 0 && replaced === 1, String(replaced));

  // Colors as painted: several links to the same text must look like one, and text must stay dark.
  const paint = async (specs) => {
    await page.mouse.move(5, 5);
    await page.evaluate((list) => {
      document.getSelection().removeAllRanges();
      window.viewer.setHighlights(new Map([[1, list]]));
    }, specs);
    await settle();
    const clip = await page.$eval(".pdfnice-highlight-group.is-saved .pdfnice-highlight", (e) => {
      const r = e.getBoundingClientRect();
      return { x: Math.ceil(r.x) + 2, y: Math.ceil(r.y) + 2, width: Math.floor(r.width) - 4, height: Math.floor(r.height) - 4 };
    });
    const png = await page.screenshot({ clip, encoding: "base64" });
    return page.evaluate(async (data) => {
      const img = new Image();
      img.src = "data:image/png;base64," + data;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const counts = {};
      let darkest = 255;
      for (let i = 0; i < d.length; i += 4) {
        const k = d[i] + "," + d[i + 1] + "," + d[i + 2];
        counts[k] = (counts[k] ?? 0) + 1;
        darkest = Math.min(darkest, Math.max(d[i], d[i + 1], d[i + 2]));
      }
      return { background: Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0], darkest };
    }, png);
  };
  await page.evaluate(() => window.viewer.setScale(1.5));
  await new Promise((r) => setTimeout(r, 800));
  await page.evaluate(() => window.viewer.scrollToPage(1));
  const spec = (id, color = "rgb(255, 208, 0)", endOffset = 43) => ({
    id,
    color,
    selection: { beginIndex: 2, beginOffset: 0, endIndex: 2, endOffset },
  });
  const one = await paint([spec("a")]);
  const three = await paint([spec("a"), spec("b"), spec("c")]);
  await page.screenshot({ path: path.join(screenshotDir, "6-three-links.png") });
  check("three links to the same text look like one", one.background === three.background, JSON.stringify({ one, three }));
  check("text under a highlight stays dark", one.darkest < 60, String(one.darkest));
  const top = await page.evaluate((list) => {
    window.viewer.setHighlights(new Map([[1, list]]));
    const els = document.querySelectorAll(".pdfnice-highlight-group.is-saved .pdfnice-highlight");
    return els[els.length - 1].style.backgroundColor;
  }, [spec("small", "rgb(255, 0, 0)", 9), spec("large")]);
  check("smaller highlight is drawn on top", top === "rgb(255, 0, 0)", top);

  check("no page errors", errors.length === 0, errors.join(" | "));
} finally {
  await browser.close();
  await ctx.dispose();
}

console.log(`\nScreenshots: ${screenshotDir}`);
process.exit(failures.length ? 1 : 0);
