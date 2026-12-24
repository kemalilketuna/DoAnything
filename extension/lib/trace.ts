import { pickScript } from '../../shared/page.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import type { CallFrame, StackTrace } from '../../shared/stack.ts';
import { formatTrace, LOCALS_MAX, parsePoint, readCode, TRACE_MAX, validHit, type TraceHit, type TraceOn } from '../../shared/trace.ts';
import type { CdpSession } from './cdp.ts';
import { startRecording, stopRecording, type Recording } from './recording.ts';

type Req = Extract<ExtensionRequest, { op: 'trace' }>;
type Data = { on: TraceOn; since: number; hits: TraceHit[]; pending: Set<Promise<void>>; off(): Promise<unknown> };

// `new Error().stack` taken inside a breakpoint condition: the condition's own frames come first and are dropped.
export function parseStack(stack: unknown): StackTrace {
  const lines = String(stack).slice(0, 10_000).split('\n').filter((l) => /^\s*at /.test(l));
  while (lines[0]?.includes('(eval at ')) lines.shift();
  const callFrames = lines.flatMap((l): CallFrame[] => {
    const m = /^\s*at (?:(.*) \()?(.*?):(\d+):(\d+)\)?$/.exec(l);
    if (!m) return [];
    // "async Foo.bar [as baz]" and "new Foo" -> the function's own name, as the debugger gives it
    const name = (m[1] ?? '').replace(/^(async|new) /, '').replace(/ \[as .*\]$/, '').split('.').pop()!;
    return [{ functionName: name === '<anonymous>' ? '' : name, url: m[2]!.replace(/^async /, ''), lineNumber: Number(m[3]) - 1, columnNumber: Number(m[4]) - 1 }];
  });
  return { callFrames };
}

// Never pauses the page: the breakpoint's condition stores the values in the page and returns false.
async function armPoint(s: CdpSession, r: Recording<Data>, on: { at: string; exprs: string[] }): Promise<string> {
  const { query, line, col } = parsePoint(on.at);
  const sc = pickScript([...r.scripts.values()], query);
  const condition = `(() => { try { const __da_a = (globalThis.${r.g} ||= []); if (__da_a.length < ${TRACE_MAX}) __da_a.push({ t: Date.now(), values: ${readCode(on.exprs)}, stack: String(new Error().stack).slice(0, 10000) }); } catch {} return false; })()`;
  const pos = { lineNumber: line - 1, columnNumber: col - 1 };
  // by URL: every frame that loads the script, also after a reload
  const at = sc.url
    ? (await s.send('Debugger.setBreakpointByUrl', { url: sc.url, ...pos, condition })).locations[0]
    : (await s.send('Debugger.setBreakpoint', { location: { scriptId: sc.id, ...pos }, condition }).catch(() => null))?.actualLocation;
  if (!at) throw new Error(`no code at ${on.at}: check the line and column with "da source"`);
  return `${sc.url || `script ${sc.id}`}:${at.lineNumber + 1}:${at.columnNumber + 1}`;
}

// The page stands still while the variables of the top function are read (a few ms).
async function readPause(s: CdpSession, r: Recording<Data>, p: any): Promise<void> {
  const d = r.data;
  if ((p.reason !== 'XHR' && p.reason !== 'EventListener') || d.hits.length >= TRACE_MAX) return;
  const top = p.callFrames[0];
  const names = new Set<string>();
  for (const sc of top?.scopeChain ?? []) {
    if (!['local', 'block', 'catch'].includes(sc.type) || !sc.object?.objectId) continue;
    const { result } = await s.send('Runtime.getProperties', { objectId: sc.object.objectId, ownProperties: true });
    for (const v of result) if (names.size < LOCALS_MAX && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(v.name)) names.add(v.name);
  }
  const read = names.size ? await s.send('Debugger.evaluateOnCallFrame', { callFrameId: top.callFrameId, expression: readCode([...names], true), returnByValue: true, silent: true }) : undefined;
  const frames = (list: any[]): CallFrame[] => list.map((f) => ({ functionName: f.functionName, url: f.url || r.scripts.get(f.location.scriptId)?.url || '', lineNumber: f.location.lineNumber, columnNumber: f.location.columnNumber ?? 0 }));
  const hit = validHit({
    t: Date.now(), what: p.reason === 'XHR' ? p.data?.url : String(p.data?.eventName ?? '').replace(/^listener:/, ''),
    values: read?.result?.value ?? [], stack: { callFrames: frames(p.callFrames), parent: p.asyncStackTrace },
  });
  if (hit) d.hits.push(hit);
  if (d.hits.length >= TRACE_MAX) await d.off();
}

export async function trace(s: CdpSession, req: Req): Promise<string> {
  if (req.action === 'start') {
    const { on } = req;
    let where = '';
    const data: Data = { on, since: Date.now(), hits: [], pending: new Set(), off: async () => {} };
    const r = await startRecording<Data>(s, 'trace', data, {
      async paused(p, rec) {
        const job = readPause(s, rec, p);
        rec.data.pending.add(job);
        await job.finally(() => rec.data.pending.delete(job));
      },
      async arm(rec) {
        await s.send('Runtime.setAsyncCallStackDepth', { maxDepth: 8 });
        if ('at' in on) return void (where = await armPoint(s, rec, on));
        const [set, unset, params] = 'xhr' in on ? ['DOMDebugger.setXHRBreakpoint', 'DOMDebugger.removeXHRBreakpoint', { url: on.xhr }] as const : ['DOMDebugger.setEventListenerBreakpoint', 'DOMDebugger.removeEventListenerBreakpoint', { eventName: on.event }] as const;
        rec.data.off = () => s.send(unset, params).catch(() => {});
        await s.send(set, params);
      },
    });
    // these two breakpoints outlive Debugger.disable: every way a recording ends takes them off
    const unlisten = r.stop;
    r.stop = () => (unlisten(), void data.off());
    return `trace started${where ? ` at ${where}` : ''}`;
  }
  const d = s.rec?.kind === 'trace' ? (s.rec.data as Data) : undefined;
  if (d) {
    await d.off();
    await Promise.allSettled([...d.pending]);
  }
  const { data, values, lost } = await stopRecording<Data>(s, 'trace', `(Array.isArray(c) ? c.slice(0, ${TRACE_MAX}) : [])`);
  const hits = [...data.hits, ...values.flatMap((v) => (Array.isArray(v) ? v : [])).flatMap((h) => validHit({ ...h, stack: parseStack(h?.stack) }) ?? [])];
  return formatTrace(data.on, hits, data.since, { raw: req.raw, notes: lost && 'at' in data.on ? [`${lost} frame(s) navigated or closed since start: their records are lost`] : [] });
}
