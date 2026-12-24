import { alreadyRunning, notRunning, type RecordingKind } from '../shared/coverage.ts';
import { WATCH_MS } from '../shared/protocol.ts';
import type { Gecko, Tab } from './session.ts';

// `da coverage` and `da trace`: chrome code in the tab's content process makes one SpiderMonkey Debugger over the page and its
// same-process iframes. Handlers run in that process (no pause, no round trip); onNewScript sees scripts loaded later before they run.
// The state hangs off `Services` (every console global of the process sees it; a console is replaced after an error) of that
// process, keyed by browsing context id, and a chrome-side timer drops it if `stop` never comes.
const MAX_FRAMES = 100;

const startCode = (kind: RecordingKind, setup: string) => `
  let m; for (const u of ['moz-src:///devtools/platform/jsdebugger.sys.mjs', 'resource://gre/modules/jsdebugger.sys.mjs']) { try { m = ChromeUtils.importESModule(u); break; } catch {} }
  if (!m) throw new Error('the Debugger API is not available in this browser');
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const all = Services.__daRec ||= new Map();
  const id = w.browsingContext.id, old = all.get(id);
  if (old) { if (old.doc === w.document) return { running: old.kind }; old.drop(); }
  m.addDebuggerToGlobal(globalThis);
  const dbg = new Debugger(), wins = [w];
  const addFrames = (d, depth) => { for (const f of d.querySelectorAll('iframe,frame')) { if (depth > 8 || wins.length > ${MAX_FRAMES}) return;
    try { const fw = f.contentWindow; if (fw) { dbg.addDebuggee(fw); wins.push(fw); addFrames(fw.document, depth + 1); } } catch {} } };
  const st = { kind: '${kind}', doc: w.document, timer: 0, undo: [], drop() { clearTimeout(st.timer); for (const f of st.undo) { try { f(); } catch {} } dbg.onNewScript = undefined; dbg.onEnterFrame = undefined; dbg.clearAllBreakpoints(); dbg.removeAllDebuggees(); if (all.get(id) === st) all.delete(id); } };
  all.set(id, st);
  try {
    dbg.addDebuggee(w); addFrames(w.document, 0);
    const result = (() => { ${setup} })();
    st.timer = setTimeout(() => st.drop(), ${WATCH_MS});
    return { result };
  } catch (e) { st.drop(); throw e; }`;

const stopCode = (kind: RecordingKind, read: string) => `
  const st = Services.__daRec?.get(w.browsingContext.id);
  if (!st || st.kind !== '${kind}') return { state: 'none' };
  if (st.doc !== w.document) { st.drop(); return { state: 'navigated' }; }
  const out = ${read};
  st.drop();
  return { state: 'ok', out };`;

// `setup` runs in the content process with `dbg`, `st`, `w` and `wins` (the windows covered); its value is returned.
export async function startRecording(g: Gecko, s: Tab, kind: RecordingKind, setup: string): Promise<unknown> {
  const r = await g.content(s, startCode(kind, setup)) as { running?: string; result?: unknown } | undefined;
  if (r?.running) throw alreadyRunning(r.running === 'trace' ? 'trace' : 'coverage');
  return r?.result;
}

// `read` is an expression over `st`, what `setup` left there.
export async function stopRecording(g: Gecko, s: Tab, kind: RecordingKind, read: string): Promise<unknown> {
  const lost = kind === 'coverage' ? 'counts' : 'records';
  const r = await g.content(s, stopCode(kind, read)) as { state?: string; out?: unknown } | undefined;
  if (r?.state === 'navigated') throw new Error(`the page navigated since ${kind} started: its ${lost} are lost; run "da ${kind} start" again`);
  if (r?.state === 'none') throw new Error(`${notRunning(kind).message} (if you did, the page navigated to another process since and its ${lost} are lost)`);
  if (r?.state !== 'ok') throw new Error(`${kind} returned an unexpected result`);
  return r.out;
}
