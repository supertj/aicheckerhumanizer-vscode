export interface OffsetRange {
  start: number;
  end: number;
}

export interface Highlight extends OffsetRange {
  color: "ai" | "suspicious";
}

export interface OffsetChange {
  rangeOffset: number;
  rangeLength: number;
  textLength: number;
}

export function shiftHighlights(ranges: readonly Highlight[], changes: readonly OffsetChange[]): Highlight[] {
  const shifted: Highlight[] = [];
  for (const range of ranges) {
    let delta = 0;
    let touched = false;
    // Every change in an event is measured against the same original document.
    for (const { rangeOffset, rangeLength, textLength } of changes) {
      if (rangeOffset + rangeLength <= range.start) {
        delta += textLength - rangeLength;
      } else if (rangeOffset < range.end) {
        touched = true;
        break;
      }
    }
    if (!touched) shifted.push({ ...range, start: range.start + delta, end: range.end + delta });
  }
  return shifted;
}

function mapOffset(offset: number, changes: readonly OffsetChange[], edge: "start" | "end"): number {
  let mapped = offset;
  // Compare against the original offset so changes in one event can arrive in any order.
  for (const { rangeOffset, rangeLength, textLength } of changes) {
    const changeEnd = rangeOffset + rangeLength;
    if (changeEnd < offset || (changeEnd === offset && (rangeLength > 0 || edge === "start"))) {
      mapped += textLength - rangeLength;
    } else if (rangeOffset < offset) {
      const boundary = edge === "start" ? rangeOffset : rangeOffset + textLength;
      mapped += boundary - offset;
    }
  }
  return mapped;
}

export function mapRewriteRange(range: OffsetRange, changes: readonly OffsetChange[]): OffsetRange {
  // Keep insertions at the edges outside the selection.
  const start = mapOffset(range.start, changes, "start");
  const end = mapOffset(range.end, changes, "end");
  return { start, end: Math.max(start, end) };
}

export function replacementRange(
  range: OffsetRange,
  original: string,
  readRange: ((range: OffsetRange) => string | undefined) | undefined,
): OffsetRange | undefined {
  return readRange?.(range) === original ? range : undefined;
}
