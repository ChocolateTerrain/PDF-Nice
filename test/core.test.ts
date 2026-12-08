import { describe, expect, it } from "vitest";
import { DEFAULT_PALETTE, hexToRgb, resolveColor } from "../src/core/colors";
import { mergeLineRects } from "../src/core/geometry";
import { formatSubpath, parseSubpath, splitLinktext } from "../src/core/subpath";
import { normalizeText, renderTemplate, textForSelection } from "../src/core/text";

describe("subpath (PDF++ compatible)", () => {
  it("parses a PDF++ selection link", () => {
    expect(parseSubpath("#page=3&selection=4,0,6,12&color=yellow")).toEqual({
      page: 3,
      selection: { beginIndex: 4, beginOffset: 0, endIndex: 6, endOffset: 12 },
      color: "yellow",
    });
  });

  it("round-trips", () => {
    const s = "#page=12&selection=10,5,10,40&color=important";
    expect(formatSubpath(parseSubpath(s))).toBe(s);
  });

  it("parses annotation, offset, rect and height", () => {
    expect(parseSubpath("page=2&annotation=12R")).toEqual({ page: 2, annotation: "12R" });
    expect(parseSubpath("#page=1&offset=10,700,")).toEqual({ page: 1, offset: { left: 10, top: 700 } });
    expect(parseSubpath("#page=1&offset=,700,1.5")).toEqual({ page: 1, offset: { left: 0, top: 700, zoom: 1.5 } });
    expect(parseSubpath("#page=1&rect=1,2,3,4&height=300")).toEqual({ page: 1, rect: [1, 2, 3, 4], height: 300 });
  });

  it("ignores junk and swaps reversed selections", () => {
    expect(parseSubpath("#page=0&selection=1,2,3&foo=bar")).toEqual({});
    expect(parseSubpath("#selection=6,12,4,0").selection).toEqual({
      beginIndex: 4,
      beginOffset: 0,
      endIndex: 6,
      endOffset: 12,
    });
  });

  it("splits and decodes link text", () => {
    expect(splitLinktext("papers/My%20Paper.pdf#page=2")).toEqual({ path: "papers/My Paper.pdf", subpath: "#page=2" });
    expect(splitLinktext("a.pdf")).toEqual({ path: "a.pdf", subpath: "" });
  });
});

describe("colors", () => {
  it("resolves names case-insensitively, rgb triples and hex", () => {
    expect(resolveColor("yellow", DEFAULT_PALETTE)).toEqual(hexToRgb("#ffd000"));
    expect(resolveColor("255, 0, 10", DEFAULT_PALETTE)).toEqual([255, 0, 10]);
    expect(resolveColor("#f00", DEFAULT_PALETTE)).toEqual([255, 0, 0]);
    expect(resolveColor("nope", DEFAULT_PALETTE)).toBeNull();
  });
});

describe("text", () => {
  const items = [{ str: "Hello wor" }, { str: "ld, this is", hasEOL: true }, { str: "a test." }];

  it("extracts selected text from items", () => {
    expect(textForSelection(items, { beginIndex: 0, beginOffset: 6, endIndex: 2, endOffset: 1 })).toBe(
      "world, this is\na",
    );
    expect(textForSelection(items, { beginIndex: 1, beginOffset: 4, endIndex: 1, endOffset: 8 })).toBe("this");
  });

  it("normalizes line breaks and hyphenation", () => {
    expect(normalizeText("an exam-\nple  of\n text")).toBe("an example of text");
    expect(normalizeText("Jean-\nPaul")).toBe("Jean- Paul");
    expect(normalizeText("exam-\nple", { joinHyphenatedWords: false })).toBe("exam- ple");
  });

  it("renders templates without evaluating anything", () => {
    expect(renderTemplate("> {{ text }} ({{file.basename}}, p.{{page}}){{missing}}", {
      text: "hi",
      "file.basename": "Paper",
      page: 3,
    })).toBe("> hi (Paper, p.3)");
  });
});

describe("geometry", () => {
  it("merges boxes on the same line, keeps lines apart", () => {
    const merged = mergeLineRects([
      { left: 0, top: 0, width: 50, height: 10 },
      { left: 52, top: 1, width: 40, height: 10 },
      { left: 0, top: 14, width: 30, height: 10 },
      { left: 10, top: 2, width: 5, height: 6 }, // inside the first
      { left: 0, top: 30, width: 0.1, height: 10 }, // too thin
    ]);
    expect(merged).toEqual([
      { left: 0, top: 0, width: 92, height: 11 },
      { left: 0, top: 14, width: 30, height: 10 },
    ]);
  });
});
