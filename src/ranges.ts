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

export function replacementRange(
  start: number,
  original: string,
  readRange: ((range: OffsetRange) => string | undefined) | undefined,
): OffsetRange | undefined {
  const range = { start, end: start + original.length };
  return readRange?.(range) === original ? range : undefined;
}
