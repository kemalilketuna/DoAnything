import type { ExtensionRequest } from '../shared/protocol.ts';
import { cap } from '../shared/page.ts';
import { formatTrace, LOCALS_MAX, parsePoint, readCode, SHOW, TRACE_FRAMES, TRACE_MAX, validHit, type TraceOn } from '../shared/trace.ts';
import { startRecording, stopRecording } from './recording.ts';
import type { Gecko, Tab } from './session.ts';
import { findSource } from './sources.ts';

type Req = Extract<ExtensionRequest, { op: 'trace' }>;

// Runs in the tab's content process, so the page never pauses. `record` reads the values in the frame itself (frame.eval:
// the page's own compartment, no chrome privileges) and gets one string back. Positions are 1-based here, 0-based in a hit.
const RECORD = `
  st.hits = []; st.on = ON; st.since = Date.now();
  let busy = false;
  const stackOf = (f) => {
    const root = { callFrames: [] }; let at = root, n = 0, saved = null;
    for (let x = f; x && n < ${TRACE_FRAMES}; x = x.older) {
      if (x.script) { const p = x.script.getOffsetMetadata(x.offset); at.callFrames.push({ functionName: String(x.callee?.displayName || '').slice(0, 200), url: String(x.script.url || '').slice(0, 2000), lineNumber: p.lineNumber - 1, columnNumber: p.columnNumber - 1 }); n++; }
      if (!x.older) saved = x.olderSavedFrame;
    }
    for (let x = saved; x && n < ${TRACE_FRAMES}; x = x.parent || x.asyncParent) {
      if (/^(resource|chrome|moz-src):/.test(x.source || '')) continue;
      if (x.asyncCause) at = at.parent = { description: String(x.asyncCause).slice(0, 100), callFrames: [] };
      at.callFrames.push({ functionName: String(x.functionDisplayName || '').slice(0, 200), url: String(x.source || '').slice(0, 2000), lineNumber: x.line - 1, columnNumber: x.column - 1 }); n++;
    }
    return root;
  };
  const text = (r) => (typeof r?.return === 'string' && r.return.length < 500000 ? r.return : undefined);
  const record = (f, what, read) => {
    if (busy || st.hits.length >= ${TRACE_MAX}) return;
    busy = true; // reading a value may run the traced code itself
    try { st.hits.push({ t: Date.now(), what, values: read(f), stack: stackOf(f) }); } finally { busy = false; }
  };
  // The variables of the frame's own function (its blocks and its function scope, no closures) that have a value by now.
  const locals = (f) => {
    const out = [];
    for (let env = f.environment; env && env.type === 'declarative'; env = env.parent) {
      for (const name of env.names()) {
        if (out.length >= ${LOCALS_MAX}) return out;
        if (name === 'arguments' || out.some((o) => o[0] === name)) continue;
        let v; try { v = env.getVariable(name); } catch { continue; }
        if (v === undefined || (v && typeof v === 'object' && !(v instanceof Debugger.Object))) continue; // no value yet, or optimized out
        const s = text(f.evalWithBindings(SHOW_CODE, { __da_v: v }));
        if (s !== undefined) out.push([name, s]);
      }
      if (env.calleeScript || env.callee) break;
    }
    return out;
  };`;

const POINT = `
  const { url, line, col, code } = AT;
  const armed = new Set(); // sources: the same script in two frames is two sources
  let first;
  const exprs = (f) => { const s = text(f.eval('JSON.stringify(' + code + ')')); return s === undefined ? [] : JSON.parse(s); };
  const after = (p) => p.lineNumber > line || (p.lineNumber === line && p.columnNumber >= col);
  const arm = (scripts) => {
    const best = new Map();
    for (const near of [{ minLine: line, minColumn: col, maxLine: line, maxColumn: col + 2000 }, { minLine: line, maxLine: line + 50 }]) {
      for (const x of scripts) {
        if (x.url !== url || armed.has(x.source)) continue;
        let ps; try { ps = x.getPossibleBreakpoints(near); } catch { continue; }
        for (const p of ps) { const b = best.get(x.source)?.p; if (after(p) && (!b || p.lineNumber < b.lineNumber || (p.lineNumber === b.lineNumber && p.columnNumber < b.columnNumber))) best.set(x.source, { x, p }); }
      }
      if (best.size) break;
    }
    for (const [source, { x, p }] of best) { armed.add(source); x.setBreakpoint(p.offset, { hit(f) { record(f, undefined, exprs); return undefined; } }); first ??= { line: p.lineNumber, col: p.columnNumber }; }
  };
  arm(dbg.findScripts());
  if (!first) throw new Error('no code at line ' + line + ', column ' + col + ' of the script: check them with "da source"');
  dbg.onNewScript = (s) => { if (s.url !== url) return; const list = [s]; for (let i = 0; i < list.length; i++) { try { list.push(...list[i].getChildScripts()); } catch {} } arm(list); };
  return first;`;

// The browser announces a request while the code that sends it is still on the stack.
const XHR = `
  const seen = { observe(subject) {
    try {
      const c = subject.QueryInterface(Ci.nsIHttpChannel), type = c.loadInfo?.externalContentPolicyType;
      if ((type !== Ci.nsIContentPolicy.TYPE_XMLHTTPREQUEST && type !== Ci.nsIContentPolicy.TYPE_FETCH) || !c.URI.spec.includes(st.on.xhr)) return;
      const f = dbg.getNewestFrame(); // none: another page of this process sent it
      if (f) record(f, c.URI.spec, locals);
    } catch {}
  } };
  Services.obs.addObserver(seen, 'http-on-opening-request');
  st.undo.push(() => Services.obs.removeObserver(seen, 'http-on-opening-request'));`;

// The observer tells when a listener is about to run; the first frame entered then is the listener.
const EVENT = `
  const Observer = Cu.getGlobalForObject(Services).DebuggerNotificationObserver;
  if (!Observer) throw new Error('trace --event is not available in this browser version; use --at or --xhr');
  const o = new Observer(), onEvent = (n) => {
    if (n.type !== 'domEvent' || n.event?.type !== st.on.event) return;
    dbg.onEnterFrame = n.phase === 'pre' && st.hits.length < ${TRACE_MAX} ? (f) => { dbg.onEnterFrame = undefined; record(f, st.on.event, locals); return undefined; } : undefined;
  };
  o.addListener(onEvent);
  for (const x of wins) o.connect(x);
  st.undo.push(() => { o.removeListener(onEvent); for (const x of wins) { try { o.disconnect(x); } catch {} } });`;

async function start(g: Gecko, s: Tab, on: TraceOn): Promise<string> {
  // functions as replacements: a `$&` in the user's text would otherwise be a pattern
  const head = RECORD.replace('ON;', () => `${JSON.stringify(on)};`).replace('SHOW_CODE', () => JSON.stringify(`(${SHOW})(__da_v)`));
  if (!('at' in on)) {
    await startRecording(g, s, 'trace', head + ('xhr' in on ? XHR : EVENT));
    return 'trace started';
  }
  const { query, line, col } = parsePoint(on.at);
  const { url } = await findSource(g, s, query);
  if (!url) throw new Error(`script ${query} has no URL: it cannot be traced on Zen/Firefox`);
  const p = await startRecording(g, s, 'trace', head + POINT.replace('AT;', () => `${JSON.stringify({ url, line, col, code: readCode(on.exprs) })};`)) as { line: number; col: number };
  return `trace started at ${url}:${p.line}:${p.col}`;
}

export async function trace(g: Gecko, s: Tab, req: Req): Promise<string> {
  if (req.action === 'start') return start(g, s, req.on);
  const r = await stopRecording(g, s, 'trace', '{ on: st.on, since: st.since, hits: st.hits }') as { on: TraceOn; since: number; hits: unknown[] };
  return cap(formatTrace(r.on, r.hits.flatMap((h) => validHit(h) ?? []), r.since, { raw: req.raw }));
}
