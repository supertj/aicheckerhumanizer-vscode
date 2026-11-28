import { describe, expect, it } from "vitest";
import { mapRewriteRange, replacementRange, shiftHighlights, type Highlight, type OffsetChange } from "../src/ranges";

const ai: Highlight = { start: 10, end: 20, color: "ai" };
const suspicious: Highlight = { start: 25, end: 30, color: "suspicious" };

describe("highlight offsets", () => {
  it("uses original offsets for all changes in the same event, in either order", () => {
    const changes = [
      { rangeOffset: 2, rangeLength: 2, textLength: 5 },
      { rangeOffset: 21, rangeLength: 2, textLength: 0 },
    ];
    const expected = [{ ...ai, start: 13, end: 23 }, { ...suspicious, start: 26, end: 31 }];
    expect(shiftHighlights([ai, suspicious], changes)).toEqual(expected);
    expect(shiftHighlights([ai, suspicious], changes.reverse())).toEqual(expected);
  });

  it("shifts by UTF-16 units and keeps boundary insertions outside the highlight", () => {
    expect(shiftHighlights([ai], [
      { rangeOffset: ai.start, rangeLength: 0, textLength: "🙂".length },
      { rangeOffset: ai.end, rangeLength: 0, textLength: 4 },
    ])).toEqual([{ ...ai, start: 12, end: 22 }]);
  });

  it("keeps adjacent edits outside the highlight", () => {
    expect(shiftHighlights([ai], [
      { rangeOffset: 9, rangeLength: 1, textLength: 0 },
      { rangeOffset: ai.end, rangeLength: 1, textLength: 2 },
    ])).toEqual([{ ...ai, start: 9, end: 19 }]);
  });

  it.each<OffsetChange>([
    { rangeOffset: 9, rangeLength: 2, textLength: 1 },
    { rangeOffset: 10, rangeLength: 10, textLength: 10 },
    { rangeOffset: 12, rangeLength: 0, textLength: 1 },
    { rangeOffset: 19, rangeLength: 5, textLength: 4 },
  ])("drops touched highlights for edit %j and retains later ranges", (change) => {
    const delta = change.textLength - change.rangeLength;
    expect(shiftHighlights([ai, suspicious], [change])).toEqual([
      { ...suspicious, start: suspicious.start + delta, end: suspicious.end + delta },
    ]);
  });

  it("shifts changes across successive document versions", () => {
    const first = shiftHighlights([ai, suspicious], [{ rangeOffset: 0, rangeLength: 0, textLength: 12 }]);
    expect(shiftHighlights(first, [{ rangeOffset: 22, rangeLength: 10, textLength: 1 }]))
      .toEqual([{ ...suspicious, start: 28, end: 33 }]);
  });
});

describe("rewrite replacement decision", () => {
  const original = "🙂 original\r\ntext";
  const selection = { start: 5, end: 5 + original.length };

  it("keeps simultaneous insertions at the start and end outside the selection", () => {
    const changes = [
      { rangeOffset: selection.end, rangeLength: 0, textLength: 6 },
      { rangeOffset: selection.start, rangeLength: 0, textLength: 2 },
    ];
    const expected = { start: selection.start + 2, end: selection.end + 2 };
    expect(mapRewriteRange(selection, changes)).toEqual(expected);
    expect(mapRewriteRange(selection, changes.reverse())).toEqual(expected);
  });

  it("checks the whole mapped range when a replacement extends the original text", () => {
    const edited = `${original} more`;
    const document = `here ${edited}`;
    const mapped = mapRewriteRange(selection, [
      { rangeOffset: selection.start, rangeLength: original.length, textLength: edited.length },
    ]);
    expect(mapped).toEqual({ start: selection.start, end: selection.start + edited.length });
    expect(replacementRange(mapped, original, (range) => document.slice(range.start, range.end))).toBeUndefined();
  });

  it("replaces at the same offsets when the exact text still matches, even if surrounding text changed", () => {
    const document = "new! " + original + "\r\nDifferent ending.";
    expect(replacementRange(selection, original, (range) => document.slice(range.start, range.end)))
      .toEqual(selection);
  });

  it.each([
    "edit! " + original,
    "here " + original.replace("original", "modified"),
    "here " + original.replace("\r\n", "\n"),
    "here ",
  ])("falls back to clipboard when the mapped range does not contain the exact original text", (document) => {
    expect(replacementRange(selection, original, (range) => document.slice(range.start, range.end))).toBeUndefined();
  });

  it("falls back to clipboard for closed documents or invalid offsets", () => {
    expect(replacementRange(selection, original, undefined)).toBeUndefined();
    expect(replacementRange(selection, original, () => undefined)).toBeUndefined();
  });
});
