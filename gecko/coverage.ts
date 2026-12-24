import { formatCoverage, HIT_CAP, type CoverageHit } from '../shared/coverage.ts';
import { startRecording, stopRecording } from './recording.ts';
import type { Gecko, Tab } from './session.ts';

// "Which functions ran", as in Chrome: a breakpoint at the first offset of every function script of an http(s) page counts and
// clears itself at HIT_CAP; scripts loaded later are armed before they run.
const MAX_BREAKPOINTS = 20_000;
const MAX_NAME = 200, MAX_URL = 2000, MAX_LINE = 1e9;

const SETUP = `
  const armed = new Set();
  let nBp = 0;
  st.hits = new Map(); st.skipped = 0;
  const isFn = (x) => x.isFunction ?? (x.parameterNames !== undefined);
  const arm = (s) => { const todo = [s]; while (todo.length) { const x = todo.pop(); if (armed.has(x)) continue; armed.add(x);
    try { todo.push(...x.getChildScripts()); } catch {}
    if (!isFn(x) || !/^https?:/.test(x.url || '')) continue;
    if (nBp >= ${MAX_BREAKPOINTS}) { st.skipped++; continue; }
    let offs; try { offs = x.getPossibleBreakpointOffsets(); } catch { continue; }
    if (!offs.length) continue;
    const off = Math.min(...offs), at = x.getOffsetMetadata(off); // where the breakpoint is, as on Chrome
    const h = { name: String(x.displayName || '').slice(0, ${MAX_NAME}), url: x.url, line: at.lineNumber, col: at.columnNumber, n: 0 }, key = x.url + ':' + x.startLine + ':' + x.startColumn;
    const bp = { hit() { if (++h.n === 1) st.hits.set(key, h); if (h.n >= ${HIT_CAP}) x.clearBreakpoint(bp); return undefined; } };
    x.setBreakpoint(off, bp); nBp++; } };
  for (const s of dbg.findScripts()) arm(s);
  dbg.onNewScript = (s) => arm(s);
  return nBp;`;
const READ = `{ hits: [...st.hits.values()].slice(0, ${MAX_BREAKPOINTS}).map((h) => ({ name: h.name, url: h.url, line: h.line, col: h.col, n: h.n })), skipped: st.skipped }`;

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const int = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);

// The result comes from a process the page runs in (names are page strings): types, lengths and the list size are checked here.
export function validHits(raw: unknown): { hits: CoverageHit[]; dropped: number } {
  if (!Array.isArray(raw)) throw new Error('coverage returned an unexpected result');
  const hits: CoverageHit[] = [];
  let dropped = 0;
  for (const h of raw.slice(0, MAX_BREAKPOINTS)) {
    const name = str(h?.name, MAX_NAME), url = str(h?.url, MAX_URL), line = int(h?.line, 1, MAX_LINE), col = int(h?.col, 1, MAX_LINE), n = int(h?.n, 1, HIT_CAP);
    if (name === undefined || url === undefined || !/^https?:/.test(url) || line === undefined || col === undefined || n === undefined) dropped++;
    else hits.push({ name, url, line, col, n });
  }
  return { hits, dropped: dropped + Math.max(0, raw.length - MAX_BREAKPOINTS) };
}

export async function coverage(g: Gecko, s: Tab, action: 'start' | 'stop'): Promise<string> {
  if (action === 'start') return `coverage started (${await startRecording(g, s, 'coverage', SETUP)} function breakpoints)`;
  const r = await stopRecording(g, s, 'coverage', READ) as { hits?: unknown; skipped?: unknown } | undefined;
  const { hits, dropped } = validHits(r?.hits);
  const notes: string[] = [];
  const skipped = int(r?.skipped, 0, 1e9);
  if (skipped) notes.push(`not covered: ${skipped} function(s) (breakpoint limit ${MAX_BREAKPOINTS} reached)`);
  if (dropped) notes.push(`${dropped} invalid entries dropped`);
  return formatCoverage(hits, { notes });
}
