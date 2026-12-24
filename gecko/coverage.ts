import { formatCoverage, HIT_CAP, type CoverageHit } from '../shared/coverage.ts';
import { WATCH_MS } from '../shared/protocol.ts';
import type { Gecko, Tab } from './session.ts';

// "Which functions ran", as in Chrome: chrome code in the tab's content process makes one SpiderMonkey Debugger and puts a
// breakpoint at the first offset of every function script of an http(s) page. The handler runs in that process (no pause,
// no round trip), counts, and clears its own breakpoint at HIT_CAP; onNewScript arms scripts loaded later before they run.
// The state hangs off `Services` (every console global of the process sees it; a console is replaced after an error) of that process, keyed by browsing context id, and a chrome-side timer drops it if `stop` never comes.
const MAX_BREAKPOINTS = 20_000;
const MAX_FRAMES = 100;
const MAX_NAME = 200, MAX_URL = 2000, MAX_LINE = 1e9;

const START = `
  let m; for (const u of ['moz-src:///devtools/platform/jsdebugger.sys.mjs', 'resource://gre/modules/jsdebugger.sys.mjs']) { try { m = ChromeUtils.importESModule(u); break; } catch {} }
  if (!m) throw new Error('the Debugger API is not available in this browser');
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const all = Services.__daCov ||= new Map();
  const id = w.browsingContext.id, old = all.get(id);
  if (old) { if (old.doc === w.document) throw new Error('coverage is already running: run "da coverage stop" first'); old.drop(); }
  m.addDebuggerToGlobal(globalThis);
  const dbg = new Debugger(), hits = new Map(), armed = new Set();
  let nBp = 0, skipped = 0;
  const isFn = (x) => x.isFunction ?? (x.parameterNames !== undefined);
  const arm = (s) => { const st = [s]; while (st.length) { const x = st.pop(); if (armed.has(x)) continue; armed.add(x);
    try { st.push(...x.getChildScripts()); } catch {}
    if (!isFn(x) || !/^https?:/.test(x.url || '')) continue;
    if (nBp >= ${MAX_BREAKPOINTS}) { skipped++; continue; }
    let offs; try { offs = x.getPossibleBreakpointOffsets(); } catch { continue; }
    if (!offs.length) continue;
    const off = Math.min(...offs), at = x.getOffsetMetadata(off); // where the breakpoint is, as on Chrome
    const h = { name: String(x.displayName || '').slice(0, ${MAX_NAME}), url: x.url, line: at.lineNumber, col: at.columnNumber, n: 0 }, key = x.url + ':' + x.startLine + ':' + x.startColumn;
    const bp = { hit() { if (++h.n === 1) hits.set(key, h); if (h.n >= ${HIT_CAP}) x.clearBreakpoint(bp); return undefined; } };
    x.setBreakpoint(off, bp); nBp++; } };
  const addFrames = (d, depth) => { for (const f of d.querySelectorAll('iframe,frame')) { if (depth > 8 || dbg.getDebuggees().length > ${MAX_FRAMES}) return;
    try { const fw = f.contentWindow; if (fw) { dbg.addDebuggee(fw); addFrames(fw.document, depth + 1); } } catch {} } };
  const st = { doc: w.document, dbg, hits, nb: () => nBp, skipped: () => skipped, timer: 0, drop() { clearTimeout(st.timer); dbg.onNewScript = undefined; dbg.clearAllBreakpoints(); dbg.removeAllDebuggees(); if (all.get(id) === st) all.delete(id); } };
  all.set(id, st);
  try {
    dbg.addDebuggee(w); addFrames(w.document, 0);
    for (const s of dbg.findScripts()) arm(s);
    dbg.onNewScript = (s) => arm(s);
    st.timer = setTimeout(() => st.drop(), ${WATCH_MS});
  } catch (e) { st.drop(); throw e; }
  return nBp;`;

const STOP = `
  const st = Services.__daCov?.get(w.browsingContext.id);
  if (!st) return { state: 'none' };
  if (st.doc !== w.document) { st.drop(); return { state: 'navigated' }; }
  const hits = [...st.hits.values()].slice(0, ${MAX_BREAKPOINTS}).map((h) => ({ name: h.name, url: h.url, line: h.line, col: h.col, n: h.n }));
  const out = { state: 'ok', hits, skipped: st.skipped() };
  st.drop();
  return out;`;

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
  if (action === 'start') return `coverage started (${await g.content(s, START)} function breakpoints)`;
  const r = await g.content(s, STOP) as { state?: string; hits?: unknown; skipped?: unknown } | undefined;
  if (r?.state === 'navigated') throw new Error('the page navigated since coverage started: its counts are lost; run "da coverage start" again');
  if (r?.state === 'none') throw new Error('coverage is not running: run "da coverage start" first (if you did, the page navigated to another process since and its counts are lost)');
  if (r?.state !== 'ok') throw new Error('coverage returned an unexpected result');
  const { hits, dropped } = validHits(r.hits);
  const notes: string[] = [];
  const skipped = int(r.skipped, 0, 1e9);
  if (skipped) notes.push(`not covered: ${skipped} function(s) (breakpoint limit ${MAX_BREAKPOINTS} reached)`);
  if (dropped) notes.push(`${dropped} invalid entries dropped`);
  return formatCoverage(hits, { notes });
}
