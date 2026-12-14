# PDF Nice

A PDF viewer for Obsidian that does not depend on Obsidian's built-in PDF viewer.
It is a replacement for the unmaintained PDF++ plugin and reads PDF++ links:

```
[[paper.pdf#page=3&selection=4,0,6,12&color=yellow|paper, p.3]]
```

## Why it is built this way

PDF++ patched Obsidian's internal PDF viewer, so Obsidian updates kept breaking it.
PDF Nice ships its own copy of pdf.js and its own viewer, and relies only on
Obsidian's public API:

| Layer | Folder | Depends on |
|---|---|---|
| Core: link format, colors, text, geometry | `src/core/` | nothing (pure TypeScript, unit-tested) |
| Viewer: rendering, zoom, selection, highlights | `src/viewer/` | DOM + bundled pdf.js only |
| Obsidian integration | `src/obsidian/`, `src/main.ts` | Obsidian's public API |
| Internals (isolated, with fallbacks) | `src/obsidian/compat.ts` | one internal call |

The only internal Obsidian API used is the one that makes `.pdf` files open in
our view. Obsidian's built-in PDF view owns the `pdf` extension, and the public
`registerExtensions()` refuses to take it over. `compat.ts` first tries the public
API, then the internal view registry, and if that ever changes, it falls back to
switching leaves with the public API. The viewer runs in a plain browser too
(`npm run dev:web`), which shows it does not depend on Obsidian.

## Features (v0.5)

- Own viewer: lazy page rendering, HiDPI, zoom (buttons, Ctrl+wheel, fit width or page),
  page labels, text selection, optional dark-mode inversion.
- Default viewer for `.pdf`. "Open in Obsidian's built-in PDF viewer" is available as a
  command and in the file menu.
- Copy link to selection: toolbar color dots, right-click menu, a command (you can bind a
  hotkey to it), and editable templates (`{{linkWithDisplay}}`, `{{text}}`, `{{pageLabel}}` …).
  Links follow your Obsidian link settings (wikilinks or Markdown links).
- **Auto-copy** (toolbar toggle): every selection is copied right away in the copy format
  picked in the toolbar and the active color. Picking another color or format re-copies it.
- A **command per template** ("Copy selection as Quote", "… as Callout", …) and
  "Insert selection into last note". You can bind any of them to a hotkey.
- **Selections across a page break** become one link: `#page=3&selection=40,10,2,7&endpage=4`
  (an extension; PDF++ cannot select across pages).
- **Link text**: "Page" (p.3), "File name" (paper), "Page + file name" (paper, p.3) or your own template, picked in the toolbar or in settings.
  "Copy link to current page" copies a page link without selecting anything.
- **Colors**: right-click a color dot in the toolbar to edit, add or delete colors (also in settings).
  On first run the PDF++ palette is imported, so custom colors in old links still show; settings
  has an "Import colors from PDF++" button for later.
- Selected text **stays marked in the PDF** while you write in a note next to it, until you click
  in the PDF or the text becomes a highlight. Copying and picking a color still work on it.
- Several links to the same text look like one highlight (the color does not get stronger).
- Right-click a highlight to **change its color** (this rewrites the link in the note) or to open the note.
- Following a link scrolls to the selection and briefly highlights it. If the PDF is already
  open (e.g. in a side split), the link goes to that tab instead of opening the PDF again;
  clicking a highlight likewise goes to its note if the note is open ("Reuse open tabs").
- Backlink highlights: text that notes link to is highlighted in its color. Clicking a
  highlight opens the note at the link; hovering shows a page preview.
- PDF++ compatible: `page`, `selection`, `color`, `offset`, `rect`, and color names.
  Colors can be edited, added and removed in settings.

## Roadmap

1. **Embeds**: render `![[file.pdf#page=..&selection=..]]` in notes (reading view
   through a post-processor, Live Preview through a CodeMirror extension), both public APIs.
2. **Writing PDF annotations**: save highlights into the PDF file with pdf-lib so other
   readers see them, and support `annotation=` links.
3. Viewer: search (Ctrl+F), outline and thumbnails sidebar, internal links and the
   annotation layer, rotation, password-protected PDFs.
4. Non-embedded fonts and CJK text: bundle pdf.js's standard fonts and CMaps.

## Installing with BRAT

1. Install **BRAT** from Obsidian's community plugins.
2. Run "BRAT: Add a beta plugin for testing" and enter `ChocolateTerrain/PDF-Nice`.
3. To try a pull request before it is merged, pick its pre-release version
   (e.g. `0.2.0-beta.1`, linked in the PR) with "Add a beta plugin with frozen version".

## Releasing

Releases are built by GitHub Actions from a tag; nothing is uploaded by hand.

- Pull request: push a tag `X.Y.Z-beta.N` on the PR branch. This creates a pre-release to try in BRAT.
- After merging: `npm run version-bump X.Y.Z` for the next version if needed, then tag
  `X.Y.Z` on `main`. This creates a full release.

The part of the tag before `-` must match `version` in `manifest.json`; the workflow
checks this and stamps the full tag into the released `manifest.json`.

## Development

```sh
npm install
npm run dev        # watch build -> main.js
npm run build      # type check + minified build
npm test           # unit tests (core)
npm run test:e2e   # real-Chrome check of the viewer (CHROME_PATH=… if needed)
npm run dev:web    # the viewer alone in a browser: http://localhost:8000
```

To test in a vault, set `OBSIDIAN_PLUGIN_DIR` to `<vault>/.obsidian/plugins/pdf-nice`
before running `npm run dev`. Every build then copies `main.js`, `manifest.json` and
`styles.css` there. With the Hot Reload community plugin installed, Obsidian reloads
the plugin automatically.

```powershell
$env:OBSIDIAN_PLUGIN_DIR = "C:\path\to\vault\.obsidian\plugins\pdf-nice"; npm run dev
```
