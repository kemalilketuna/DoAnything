import { alreadyRunning, notRunning, type RecordingKind } from '../../shared/coverage.ts';
import type { Script } from '../../shared/page.ts';
import { cutNote, debuggerOff, ended } from './cdp.ts';
import type { CdpSession } from './cdp.ts';

// `da coverage` and `da trace`: the Debugger stays on from start to stop, one recording per tab.
const MAX_CONTEXTS = 200;
export type Parsed = Script & { startLine: number; startColumn: number };
export type Recording<T = unknown> = {
  kind: RecordingKind;
  g: string; // the random global the breakpoint conditions write to, one per frame
  scripts: Map<string, Parsed>;
  contexts: Set<number>; // main-world execution contexts: each frame has its own global with its own records
  data: T;
  stop(): void; // removes the event listener; the Debugger must be off, or a pause would freeze the page
};

// `paused` handles a pause; the page is resumed after it whatever happens. `arm` sets the breakpoints.
export async function startRecording<T>(s: CdpSession, kind: RecordingKind, data: T, on: { paused(p: any, r: Recording<T>): Promise<void>; arm(r: Recording<T>): Promise<void> }): Promise<Recording<T>> {
  if (s.rec) throw alreadyRunning(s.rec.kind);
  const scripts = new Map<string, Parsed>();
  const contexts = new Set<number>();
  const g = '__da' + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const r: Recording<T> = { kind, g, scripts, contexts, data, stop: () => {} };
  r.stop = s.listen((m, p) => {
    if (m === 'Debugger.scriptParsed') {
      scripts.set(p.scriptId, { id: p.scriptId, url: p.url, startLine: p.startLine, startColumn: p.startColumn, endLine: p.endLine, length: p.length });
      if (p.executionContextAuxData?.isDefault && contexts.size < MAX_CONTEXTS) contexts.add(p.executionContextId);
    }
    if (m !== 'Debugger.paused') return;
    void (async () => {
      try {
        await on.paused(p, r);
      } catch {} finally {
        await s.send('Debugger.resume').catch(() => {}); // never leave the user's tab frozen (also covers `debugger;`)
      }
    })();
  });
  try {
    await s.send('Debugger.enable');
    await s.send('Debugger.setSkipAllPauses', { skip: false });
    await on.arm(r);
  } catch (e) {
    await debuggerOff(s);
    r.stop();
    throw e;
  }
  s.rec = r;
  ended.delete(s.tabId);
  return r;
}

// Ends the recording and reads what each frame holds: `read` is an expression over `c`, the frame's records.
// `lost` counts the frames that navigated or closed since start.
export async function stopRecording<T>(s: CdpSession, kind: RecordingKind, read: string): Promise<{ data: T; values: unknown[]; lost: number }> {
  const r = s.rec as Recording<T> | undefined;
  if (r?.kind !== kind) throw notRunning(kind, cutNote(s.tabId));
  s.rec = undefined;
  const values: unknown[] = [];
  let lost = 0;
  try {
    // the listener keeps resuming pauses until the Debugger is off (removing it first would freeze the page)
    for (const contextId of r.contexts) {
      try {
        const v = await s.send('Runtime.evaluate', { contextId, returnByValue: true, expression: `(() => { const c = globalThis.${r.g}; delete globalThis.${r.g}; return ${read}; })()` });
        if (v.exceptionDetails) throw new Error(v.exceptionDetails.text);
        values.push(v.result.value);
      } catch {
        lost++;
      }
    }
  } finally {
    await debuggerOff(s);
    r.stop();
  }
  return { data: r.data, values, lost };
}
