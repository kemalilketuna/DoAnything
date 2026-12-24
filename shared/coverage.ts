// One coverage result for both drivers (Chrome, Gecko): a function start and how often it ran.
export type CoverageHit = { name: string; url: string; line: number; col: number; n: number }; // line and col are 1-based

// `coverage` and `trace` hold the page's debugger from start to stop, so a tab runs one of them at a time.
export type RecordingKind = 'coverage' | 'trace';
export const alreadyRunning = (kind: RecordingKind) => new Error(`${kind} is already running: run "da ${kind} stop" first`);
export const notRunning = (kind: RecordingKind, why = '') => new Error(`${kind} is not running: run "da ${kind} start" first${why}`);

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
