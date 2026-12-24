import { formatAx } from '../../shared/ax.ts';
import type { AXNode } from '../../shared/ax.ts';
import { formatCoverage, HIT_CAP, type CoverageHit } from '../../shared/coverage.ts';
import { cap, frameUrls, inspectReport, listenerLine, pickScript, PAGE_INFO, readSource, sourceLine } from '../../shared/page.ts';
import type { Script } from '../../shared/page.ts';
import { INSPECT_OPS, unknownOp } from '../../shared/protocol.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { errMsg } from '../../shared/error.ts';
import { evaluate, nodeOf, withSession } from './cdp.ts';
import type { CdpSession } from './cdp.ts';
import { functionStarts } from './functions.ts';

type Req = Extract<ExtensionRequest, { op: (typeof INSPECT_OPS)[number] }>;

// Debugger.enable replays scriptParsed for existing scripts; the hook is removed and the Debugger disabled right after.
async function withDebugger<T>(s: CdpSession, fn: (scripts: Script[]) => Promise<T>): Promise<T> {
  // coverage holds the Debugger: enable would list no scripts, and the disable below would drop its breakpoints
  if (s.cov) throw new Error('coverage is running: run "da coverage stop" first');
  const scripts: Script[] = [];
  const stop = s.listen((m, p) => {
    if (m === 'Debugger.paused') void s.send('Debugger.resume').catch(() => {}); // never leave the user's tab frozen
    if (m === 'Debugger.scriptParsed') scripts.push({ id: p.scriptId, url: p.url, length: p.length, endLine: p.endLine, sourceMapURL: p.sourceMapURL });
  });
  try {
    await s.send('Debugger.enable');
    await s.send('Debugger.setSkipAllPauses', { skip: true }); // ignores `debugger;` statements and pause-on-exception
  } catch (e) {
    stop();
    await s.send('Debugger.disable').catch(() => {});
    throw e;
  }
  stop();
  try {
    return await fn(scripts);
  } finally {
    await s.send('Debugger.disable').catch(() => {});
  }
}


async function inspect(s: CdpSession): Promise<string> {
  const info = await evaluate(s, PAGE_INFO);
  const { frameTree } = await s.send('Page.getFrameTree');
  const urls = frameUrls(frameTree);
  const { cookies } = await s.send('Network.getCookies', { urls: [...new Set(urls)].filter((u) => /^https?:/.test(u)) });
  const nScripts = s.cov ? s.cov.scripts.size : await withDebugger(s, async (sc) => sc.length); // coverage holds the Debugger
  return inspectReport(info, urls.length, nScripts, cookies);
}

const GROUP = 'da-listeners';
const DESCRIBE = `function(){return this===window?'window':this.nodeName?this.nodeName.toLowerCase()+(this.id?'#'+this.id:''):String(this)}`;
const ANCESTORS = `function(){const a=[];let n=this.parentNode;while(n){a.push(n);n=n.parentNode}a.push(window);return a}`;

async function listeners(s: CdpSession, selector: string, ancestors?: boolean): Promise<string> {
  try {
    return await withDebugger(s, async (scripts) => {
      const urls = new Map(scripts.map((x) => [x.id, x.url || '(inline)']));
      const { object } = await s.send('DOM.resolveNode', { nodeId: await nodeOf(s, selector), objectGroup: GROUP });
      const targets: string[] = [object.objectId];
      if (ancestors) {
        const arr = await s.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: ANCESTORS, objectGroup: GROUP });
        const props = await s.send('Runtime.getProperties', { objectId: arr.result.objectId, ownProperties: true });
        for (const p of props.result) if (/^\d+$/.test(p.name) && p.value?.objectId) targets.push(p.value.objectId);
      }
      const lines: string[] = [];
      for (const objectId of targets) {
        const name = (await s.send('Runtime.callFunctionOn', { objectId, functionDeclaration: DESCRIBE, returnByValue: true })).result.value;
        const { listeners: ls } = await s.send('DOMDebugger.getEventListeners', { objectId });
        for (const l of ls) {
          let preview = '';
          if (l.handler?.objectId) {
            const r = await s.send('Runtime.callFunctionOn', { objectId: l.handler.objectId, functionDeclaration: 'function(){return String(this).slice(0,300)}', returnByValue: true }).catch(() => null);
            preview = String(r?.result.value ?? '');
          }
          const flags = [l.useCapture && 'capture', l.passive && 'passive', l.once && 'once'].filter(Boolean) as string[];
          lines.push(listenerLine(name, l.type, flags, `${urls.get(l.scriptId) ?? `(script ${l.scriptId})`}:${l.lineNumber + 1}:${l.columnNumber + 1}`, preview));
        }
      }
      return lines.join('\n') || '(no listeners)';
    });
  } finally {
    await s.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
  }
}

async function ax(s: CdpSession, selector?: string): Promise<string> {
  await s.send('Accessibility.enable');
  try {
    let backendNodeId: number | undefined;
    if (selector) backendNodeId = (await s.send('DOM.describeNode', { nodeId: await nodeOf(s, selector) })).node.backendNodeId;
    const { nodes } = await s.send<{ nodes: (AXNode & { backendDOMNodeId?: number })[] }>('Accessibility.getFullAXTree');
    const rootId = backendNodeId === undefined ? undefined : nodes.find((n) => n.backendDOMNodeId === backendNodeId)?.nodeId;
    if (backendNodeId !== undefined && !rootId) throw new Error(`no accessibility node for ${selector}`);
    return formatAx(nodes, { rootId }) || '(empty)';
  } finally {
    await s.send('Accessibility.disable').catch(() => {});
  }
}

async function source(s: CdpSession, query: string, grep?: string, range?: string): Promise<string> {
  return withDebugger(s, async (scripts) => {
    const { scriptSource } = await s.send('Debugger.getScriptSource', { scriptId: pickScript(scripts, query).id });
    return readSource(scriptSource, grep, range);
  });
}

// chrome.debugger has no Profiler domain, so "what ran" is measured with a breakpoint at every function start whose
// condition counts in the page and returns false (no pause, no round trip) until HIT_CAP; the cap hit pauses once and
// the breakpoint is removed. An instrumentation breakpoint pauses before each new script, which is armed then.
const MAX_SCRIPT_BYTES = 5_000_000;
const MAX_BREAKPOINTS = 20_000;
const MAX_CONTEXTS = 200;
const MAX_NOTES = 20;
const BP_BATCH = 100;

async function coverage(s: CdpSession, action: 'start' | 'stop'): Promise<string> {
  if (action === 'start') {
    if (s.cov) throw new Error('coverage is already running: run "da coverage stop" first');
    const g = '__da' + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
    type Parsed = { url: string; startLine: number; startColumn: number; length: number };
    const scripts = new Map<string, Parsed>();
    const contexts = new Set<number>(); // main-world execution contexts: each frame has its own global with its own counters
    const meta = new Map<string, { name: string; url: string; line: number; col: number }>(); // counter key -> function
    const armed = new Set<string>();
    const notes: string[] = [];
    let skipped = 0;
    const note = (m: string): void => void (notes.length < MAX_NOTES ? notes.push(m) : skipped++);
    const arm = async (id: string): Promise<void> => {
      const sc = scripts.get(id);
      if (!sc || armed.has(id) || !/^https?:/.test(sc.url)) return;
      armed.add(id);
      if (sc.length > MAX_SCRIPT_BYTES) return note(`not covered: ${sc.url} (script over ${MAX_SCRIPT_BYTES / 1_000_000} MB)`);
      const room = MAX_BREAKPOINTS - meta.size;
      if (room <= 0) return note(`not covered: ${sc.url} (breakpoint limit ${MAX_BREAKPOINTS} reached)`);
      let source: string;
      try {
        source = (await s.send('Debugger.getScriptSource', { scriptId: id })).scriptSource;
      } catch (e) {
        return note(`not covered: ${sc.url} (source not readable: ${errMsg(e)})`);
      }
      const f = functionStarts(source, room);
      if (f.error) return note(`not covered: ${sc.url} (${f.error})`);
      if (f.truncated) note(`partly covered: ${sc.url} (breakpoint limit ${MAX_BREAKPOINTS} reached)`);
      for (let i = 0; i < f.starts.length; i += BP_BATCH) {
        await Promise.all(f.starts.slice(i, i + BP_BATCH).map(async (st) => {
          // an inline script's lines are counted from its document; only its first line is shifted sideways
          const lineNumber = sc.startLine + st.line;
          const columnNumber = st.column + (st.line === 0 ? sc.startColumn : 0);
          const key = `${id}:${lineNumber}:${columnNumber}`;
          const condition = `((globalThis.${g} ||= {})[${JSON.stringify(key)}] = (globalThis.${g}[${JSON.stringify(key)}] | 0) + 1) >= ${HIT_CAP}`;
          meta.set(key, { name: st.name, url: sc.url, line: lineNumber + 1, col: columnNumber + 1 });
          await s.send('Debugger.setBreakpoint', { location: { scriptId: id, lineNumber, columnNumber }, condition }).catch(() => meta.delete(key));
        }));
      }
    };
    const stopListen = s.listen((m, p) => {
      if (m === 'Debugger.scriptParsed') {
        scripts.set(p.scriptId, { url: p.url, startLine: p.startLine, startColumn: p.startColumn, length: p.length });
        if (p.executionContextAuxData?.isDefault && contexts.size < MAX_CONTEXTS) contexts.add(p.executionContextId);
      }
      if (m !== 'Debugger.paused') return;
      void (async () => {
        try {
          if (p.reason === 'instrumentation') await arm(p.data.scriptId);
          for (const id of p.hitBreakpoints ?? []) await s.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => {}); // cap reached
        } catch {} finally {
          await s.send('Debugger.resume').catch(() => {}); // never leave the user's tab frozen (also covers `debugger;`)
        }
      })();
    });
    try {
      await s.send('Debugger.enable');
      await s.send('Debugger.setSkipAllPauses', { skip: false });
      await s.send('Debugger.setInstrumentationBreakpoint', { instrumentation: 'beforeScriptExecution' });
      for (const id of [...scripts.keys()]) await arm(id);
    } catch (e) {
      await s.send('Debugger.disable').catch(() => {});
      stopListen();
      throw e;
    }
    s.cov = { g, stop: stopListen, scripts, contexts, meta, notes, skipped: () => skipped };
    s.covering = true;
    return `coverage started (${meta.size} function breakpoints)`;
  }
  const c = s.cov;
  if (!c) throw new Error('coverage is not running: run "da coverage start" first');
  s.cov = undefined;
  s.covering = false;
  const counts = new Map<string, number>();
  let lost = 0;
  try {
    // the listener keeps resuming pauses until the Debugger is off (removing it first would freeze the page)
    for (const contextId of c.contexts) {
      try {
        const r = await s.send('Runtime.evaluate', {
          contextId, returnByValue: true,
          expression: `(() => { const c = globalThis.${c.g}, o = {}; delete globalThis.${c.g}; if (c) { let i = 0; for (const k of Object.keys(c)) { if (++i > ${MAX_BREAKPOINTS}) break; if (typeof c[k] === 'number') o[k] = c[k]; } } return o; })()`,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
        for (const [k, v] of Object.entries<unknown>(r.result.value ?? {})) {
          if (c.meta.has(k) && Number.isInteger(v) && (v as number) >= 0) counts.set(k, Math.min(HIT_CAP, (counts.get(k) ?? 0) + (v as number)));
        }
      } catch {
        lost++; // frame or page navigated away: its counters are gone
      }
    }
  } finally {
    await s.send('Debugger.disable').catch(() => {});
    c.stop();
  }
  const notes = [...c.notes];
  if (c.skipped()) notes.push(`… ${c.skipped()} more not covered`);
  if (lost) notes.push(`counts of ${lost} frame(s) lost: the page or frame navigated or closed since start`);
  const out: CoverageHit[] = [...counts].filter(([, n]) => n > 0).map(([k, n]) => ({ ...c.meta.get(k)!, n }));
  return cap(formatCoverage(out, { notes }));
}

export async function handleInspect(req: Req, tab: chrome.tabs.Tab): Promise<unknown> {
  const tabId = tab.id!;
  if (req.op === 'shot') {
    try {
      const { data } = await withSession(tabId, (s) => s.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }));
      return `data:image/png;base64,${data}`;
    } catch {
      if (!tab.active) throw new Error(`could not capture tab ${tabId} in the background and it is not the active tab of its window (ask the user to switch to it)`);
      return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    }
  }
  return withSession(tabId, (s) => {
    switch (req.op) {
      case 'inspect': return inspect(s);
      case 'listeners': return listeners(s, req.selector, req.ancestors);
      case 'ax': return ax(s, req.selector);
      case 'sources': return withDebugger(s, async (sc) => cap(sc.map(sourceLine).join('\n') || '(no scripts)'));
      case 'source': return source(s, req.query, req.grep, req.lines);
      case 'coverage': return coverage(s, req.action);
      default: return unknownOp(req);
    }
  });
}
