/**
 * The command palette's matching: every workspace action as a named command, ranked by how
 * well the typed query matches its title (in order, preferring word starts and runs).
 */

/** One palette entry. */
export interface Command {
  id: string;
  title: string;
  /** Group shown beside the title (Layout, Sync, Draw, Indicator…). */
  group: string;
  /** Extra words to match on. */
  keywords?: string;
  /** Shown on the right, e.g. a shortcut or the current state. */
  hint?: string;
  run(): void;
}

/**
 * How well `query` matches `text`: `null` when its characters do not all appear in order,
 * otherwise a score where higher is better. Consecutive characters and characters at the start
 * of a word score more; an exact prefix scores most. Matches scattered so thinly that they
 * average under two points a character (no runs, no word starts) do not count.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (q === '') return 0;
  const t = text.toLowerCase();
  let score = 0;
  let at = 0;
  let previous = -2;
  for (const ch of q) {
    if (ch === ' ') continue;
    const found = t.indexOf(ch, at);
    if (found < 0) return null;
    const wordStart = found === 0 || /[\s:×+\-/(.]/.test(t[found - 1] ?? '');
    score += 1 + (found === previous + 1 ? 3 : 0) + (wordStart ? 2 : 0);
    previous = found;
    at = found + 1;
  }
  if (score < 2 * q.replaceAll(' ', '').length) return null;
  if (t.startsWith(q)) score += 10;
  else if (t.includes(q)) score += 5;
  // Shorter titles win ties.
  return score - t.length * 0.01;
}

/** Commands matching `query`, best first (stable for equal scores), at most `limit`. */
export function rankCommands(commands: readonly Command[], query: string, limit = 50): Command[] {
  const scored: { command: Command; score: number; order: number }[] = [];
  commands.forEach((command, order) => {
    const title = fuzzyScore(query, `${command.group}: ${command.title}`);
    const keywords = command.keywords === undefined ? null : fuzzyScore(query, command.keywords);
    const score = Math.max(title ?? Number.NEGATIVE_INFINITY, (keywords ?? Number.NEGATIVE_INFINITY) - 1);
    if (Number.isFinite(score)) scored.push({ command, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, limit).map((s) => s.command);
}
