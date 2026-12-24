// One coverage result for both drivers (Chrome, Gecko): a function start and how often it ran.
export type CoverageHit = { name: string; url: string; line: number; col: number; n: number }; // line and col are 1-based

// Counting stops here per function, so a count at the cap means "this many or more".
export const HIT_CAP = 20;

export function formatCoverage(hits: CoverageHit[], opts: { maxLines?: number; notes?: string[] } = {}): string {
  const max = opts.maxLines ?? 200;
  const sorted = [...hits].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : a.line - b.line || a.col - b.col));
  const lines = sorted.slice(0, max).map((h) => `${h.name || '(anonymous)'} ${h.url}:${h.line}:${h.col} ${h.n >= HIT_CAP ? `${HIT_CAP}+` : h.n}`);
  if (sorted.length > max) lines.push(`… ${sorted.length - max} more`);
  lines.push(...(opts.notes ?? []));
  return hits.length ? lines.join('\n') : ['(no functions ran)', ...(opts.notes ?? [])].join('\n');
}
