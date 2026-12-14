import { formatAx } from '../../shared/ax.ts';
import type { AXNode } from '../../shared/ax.ts';
import { formatCoverage } from '../../shared/coverage.ts';
import { cap, frameUrls, inspectReport, pickScript, PAGE_INFO, readSource, sourceLine } from '../../shared/page.ts';
import type { Script } from '../../shared/page.ts';
import { INSPECT_OPS, unknownOp } from '../../shared/protocol.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { evaluate, nodeOf, withSession } from './cdp.ts';
import type { CdpSession } from './cdp.ts';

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
  const nScripts = s.cov ? s.cov.scripts.length : await withDebugger(s, async (sc) => sc.length); // coverage holds the Debugger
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
            preview = String(r?.result.value ?? '').replace(/\s+/g, ' ');
          }
          const flags = [l.useCapture && 'capture', l.passive && 'passive', l.once && 'once'].filter(Boolean).join(',');
          lines.push(`${name}  ${l.type}${flags ? ` [${flags}]` : ''}  ${urls.get(l.scriptId) ?? `(script ${l.scriptId})`}:${l.lineNumber + 1}:${l.columnNumber + 1}  ${preview}`);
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

// chrome.debugger does not expose the Profiler domain, so "what ran" is measured with breakpoints at
// function starts: each pause is resumed at once, hit locations are counted, a hot one is removed after HIT_CAP.
const HIT_CAP = 20;
const MAX_BREAKPOINTS = 2000;
const COV_SCRIPTS = 80;

async function coverage(s: CdpSession, action: 'start' | 'stop'): Promise<string> {
  if (action === 'start') {
    if (s.cov) throw new Error('coverage is already running: run "da coverage stop" first');
    const scripts: (Script & { endColumn?: number })[] = [];
    const hits: NonNullable<CdpSession['cov']>['hits'] = new Map();
    const bps = new Map<string, string>(); // breakpointId -> hit key
    const stopListen = s.listen((m, p) => {
      if (m === 'Debugger.scriptParsed') scripts.push({ id: p.scriptId, url: p.url, length: p.length, endLine: p.endLine, endColumn: p.endColumn });
      if (m !== 'Debugger.paused') return;
      for (const id of p.hitBreakpoints ?? []) {
        const f = p.callFrames[0];
        const key = bps.get(id) ?? `${f.location.scriptId}:${f.location.lineNumber}`;
        const h = hits.get(key) ?? { name: f.functionName, scriptId: f.location.scriptId, line: f.location.lineNumber + 1, n: 0 };
        hits.set(key, h);
        if (++h.n >= HIT_CAP) void s.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => {});
      }
      void s.send('Debugger.resume').catch(() => {}); // never leave the user's tab frozen (also covers `debugger;`)
    });
    const urls = new Map<string, string>();
    try {
      await s.send('Debugger.enable');
      await s.send('Debugger.setSkipAllPauses', { skip: false });
      let left = MAX_BREAKPOINTS;
      for (const sc of scripts.filter((x) => /^https?:/.test(x.url)).slice(0, COV_SCRIPTS)) {
        if (left <= 0) break;
        urls.set(sc.id, sc.url);
        const { locations } = await s.send('Debugger.getPossibleBreakpoints', {
          start: { scriptId: sc.id, lineNumber: 0, columnNumber: 0 },
          end: { scriptId: sc.id, lineNumber: sc.endLine, columnNumber: sc.endColumn ?? 0 },
          restrictToFunctionStart: true,
        });
        for (const loc of locations.slice(0, left)) {
          const r = await s.send('Debugger.setBreakpoint', { location: loc }).catch(() => null);
          if (r) bps.set(r.breakpointId, `${loc.scriptId}:${loc.lineNumber}`);
          left--;
        }
      }
    } catch (e) {
      stopListen();
      await s.send('Debugger.disable').catch(() => {});
      throw e;
    }
    s.cov = { stop: stopListen, scripts, hits, urls };
    s.covering = true;
    return `coverage started (${bps.size} function breakpoints)`;
  }
  const c = s.cov;
  if (!c) throw new Error('coverage is not running: run "da coverage start" first');
  s.cov = undefined;
  s.covering = false;
  c.stop();
  await s.send('Debugger.disable').catch(() => {});
  const byScript = new Map<string, { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[]>();
  for (const h of c.hits.values()) {
    const l = byScript.get(h.scriptId) ?? [];
    byScript.set(h.scriptId, l);
    l.push({ functionName: h.name, ranges: [{ startOffset: h.line, endOffset: h.line, count: h.n }] }); // the offset slot carries the line
  }
  const result = [...byScript].map(([scriptId, functions]) => ({ scriptId, url: c.urls.get(scriptId) ?? '', functions }));
  return cap(formatCoverage(result, {}, { offsetToLine: (_id, off) => off })) || '(no functions ran)';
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
