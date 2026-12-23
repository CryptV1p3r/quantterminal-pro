/** Where the tags of lines close to each other go: side by side instead of on top of each other. */

export interface TagBox {
  /** Middle of the tag, or `null` while its line is off the chart. */
  y: number | null;
  width: number;
}

/**
 * How far each tag stands from the right edge the tags share. Earlier tags keep their place; one that
 * would cover them moves left past them, unless that takes it off a chart `room` pixels wide.
 */
export function tagOffsets(tags: readonly TagBox[], height: number, room: number, gap = 4): number[] {
  const placed: { y: number; from: number; to: number }[] = [];
  return tags.map(({ y, width }) => {
    if (y === null) return 0;
    const near = placed.filter((p) => Math.abs(p.y - y) < height + 1).sort((a, b) => a.from - b.from);
    let from = 0;
    for (const p of near) if (from < p.to + gap && p.from < from + width + gap) from = p.to + gap;
    if (from + width > room) from = 0;
    placed.push({ y, from, to: from + width });
    return from;
  });
}
