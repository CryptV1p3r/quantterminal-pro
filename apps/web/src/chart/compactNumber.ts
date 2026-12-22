/** `1.23K`, `4.5M`, `6.78B`: volume in at most four significant figures. */
export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  for (const [unit, size] of [
    ['T', 1e12],
    ['B', 1e9],
    ['M', 1e6],
    ['K', 1e3],
  ] as const) {
    if (abs >= size) return `${(value / size).toFixed(abs / size >= 100 ? 1 : 2)}${unit}`;
  }
  if (value === 0) return '0';
  return abs >= 100 ? value.toFixed(0) : value.toFixed(abs >= 1 ? 2 : 4);
}
