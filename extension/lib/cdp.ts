import { createConsoleLog } from '../../shared/consolelog.ts';
import { errMsg } from '../../shared/error.ts';
import { buildHar, harBodies } from '../../shared/har.ts';
import { createNetLog, describeBody, formatDetail } from '../../shared/netlog.ts';
import type { BodyData } from '../../shared/netlog.ts';
import { noMatch } from '../../shared/page.ts';
import { CDP_OPS, ONE_SHOT_MS, WATCH_MS } from '../../shared/protocol.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { notWatched, readLog, requestEntry } from '../../shared/watchlog.ts';
import { createCapture, type Capture, type CaptureSink } from '../../shared/capture.ts';

const CDP_TIMEOUT_MS = 8000;

export type CdpSession = {
  tabId: number;
  watching: boolean;
  capture?: Capture;
  captureRequests?: Map<string, { method?: string; status?: number; mimeType?: string; hasPostData?: boolean; postData?: string }>;
  covering?: boolean; // coverage running: keep the session as long as a watch
  cov?: { stop(): void; scripts: unknown[]; hits: Map<string, { name: string; scriptId: string; line: number; n: number }>; urls: Map<string, string> };
  listeners: Set<(method: string, params: any) => void>; // temporary hooks for one-shot calls
  listen(fn: (method: string, params: any) => void): () => void; // returns the remover
  net: ReturnType<typeof createNetLog>;
  con: ReturnType<typeof createConsoleLog>;
  timer?: ReturnType<typeof setTimeout>;
  queue?: Promise<unknown>; // withSession calls on this tab, one at a time
  send<T = any>(method: string, params?: object): Promise<T>;
};

const sessions = new Map<number, CdpSession>(); // bounded by open tabs; entries removed on every detach
const attaching = new Map<number, Promise<CdpSession>>();
let captureSink: CaptureSink | undefined;
export function setCaptureSink(sink: CaptureSink): void { captureSink = sink; }

function attachError(e: unknown): Error {
  const m = errMsg(e);
  if (/chrome:\/\/|chrome-extension:\/\/|Cannot access|devtools:\/\//i.test(m)) return new Error(`cannot inspect this page (chrome:// and extension pages are not debuggable): ${m}`);
  if (/Another debugger/i.test(m)) return new Error('another debugger (DevTools or an extension) is already attached to this tab; close it first');
  if (/No tab with given id|No target/i.test(m)) return new Error('tab is gone or not debuggable');
  return new Error(`cannot attach debugger: ${m}`);
}

// shortcut: test-only. chrome.storage.local `cdpIdleOverride` = { oneShotMs, watchMs } shortens idle detach for e2e.
async function idleMs(watching: boolean): Promise<number> {
  try {
    const o = (await chrome.storage.local.get('cdpIdleOverride')).cdpIdleOverride as { oneShotMs?: number; watchMs?: number } | undefined;
    const v = watching ? o?.watchMs : o?.oneShotMs;
    if (typeof v === 'number' && v > 0) return v;
  } catch {}
  return watching ? WATCH_MS : ONE_SHOT_MS;
}

async function touch(s: CdpSession): Promise<void> {
  clearTimeout(s.timer);
  const ms = await idleMs(s.watching || !!s.covering);
  if (sessions.get(s.tabId) !== s) return; // detached meanwhile
  clearTimeout(s.timer);
  s.timer = setTimeout(() => void detach(s.tabId), ms);
}

// Drops timer, buffers and map entry; the debugger is detached unless Chrome already did it.
export async function detach(tabId: number, alreadyDetached = false): Promise<void> {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  clearTimeout(s.timer);
  s.watching = false;
  if (s.capture) {
    const recording = s.capture; s.capture = undefined;
    recording.issue('debugger detached before record-stop');
    try { await recording.finish(); } catch {}
  }
  s.listeners.clear();
  s.net.clear();
  s.con.clear();
  if (!alreadyDetached) await chrome.debugger.detach({ tabId }).catch(() => {});
}

function make(tabId: number): CdpSession {
  return {
    tabId, watching: false, net: createNetLog(), con: createConsoleLog(), listeners: new Set(),
    listen(fn) {
      this.listeners.add(fn);
      return () => void this.listeners.delete(fn);
    },
    send(method, params) {
      let t: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(`CDP ${method} timed out`)), CDP_TIMEOUT_MS)));
      return Promise.race([chrome.debugger.sendCommand({ tabId }, method, params) as Promise<any>, timeout]).finally(() => clearTimeout(t));
    },
  };
}

async function getSession(tabId: number): Promise<CdpSession> {
  const have = sessions.get(tabId);
  if (have) return have;
  let p = attaching.get(tabId);
  if (!p) {
    p = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
      } catch (e) {
        // A restarted worker loses its map while Chrome keeps the attach: reclaim our own stale one.
        if (!/already attached/i.test(errMsg(e))) throw attachError(e);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        await chrome.debugger.attach({ tabId }, '1.3').catch((e2) => {
          throw attachError(e2);
        });
      }
      const s = make(tabId);
      sessions.set(tabId, s);
      return s;
    })().finally(() => attaching.delete(tabId));
    attaching.set(tabId, p);
  }
  return p;
}

// One-shot commands (inspect, actions) reuse an existing attach; idle timer restarts after fn. They run one at a time per
// tab: two at once would release each other's object group, undo each other's focus emulation or turn the Debugger off mid-call.
export async function withSession<T>(tabId: number, fn: (s: CdpSession) => Promise<T>): Promise<T> {
  const s = await getSession(tabId);
  const run = (s.queue ?? Promise.resolve()).then(async () => {
    await touch(s);
    try {
      return await fn(s);
    } finally {
      if (sessions.get(tabId) === s) await touch(s);
    }
  });
  s.queue = run.catch(() => {});
  return run;
}

// A page exception becomes the error, with its message.
export async function evaluate(s: CdpSession, expression: string): Promise<any> {
  const r = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}

export async function nodeOf(s: CdpSession, selector: string): Promise<number> {
  const { root } = await s.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await s.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(noMatch(selector));
  return nodeId;
}

async function watched(tabId: number): Promise<CdpSession> {
  const s = sessions.get(tabId);
  if (!s?.watching) throw notWatched(tabId);
  await touch(s);
  return s;
}

export function initCdp(): void {
  chrome.debugger.onEvent.addListener((src, method, params) => {
    const s = src.tabId !== undefined ? sessions.get(src.tabId) : undefined;
    if (s) for (const fn of [...s.listeners]) fn(method, params);
    if (!s?.watching) return;
    s.capture?.push(method, params);
    s.net.handle(method, params);
    s.con.handle(method, params);
    const recording = s.capture;
    if (recording && method === 'Network.requestWillBeSent') {
      const p = params as any;
      const requests = s.captureRequests!;
      if (requests.size >= 10_000) recording.issue('pending request metadata limit exceeded');
      else requests.set(p.requestId, { method: p.request?.method, hasPostData: p.request?.hasPostData, postData: p.request?.postData });
    }
    if (recording && method === 'Network.responseReceived') {
      const p = params as any, entry = s.captureRequests?.get(p.requestId);
      if (entry) Object.assign(entry, { status: p.response?.status, mimeType: p.response?.mimeType });
    }
    if (recording && method === 'Network.loadingFailed') s.captureRequests?.delete(String(params?.requestId));
    if (recording && method === 'Network.loadingFinished') {
      const requestId = params?.requestId;
      if (typeof requestId !== 'string') { recording.issue('completed response had no request ID'); return; }
      const entry = s.captureRequests?.get(requestId);
      s.captureRequests?.delete(requestId);
      if (!entry) recording.issue(`request metadata unavailable: ${requestId}`);
      recording.track(async () => {
        if (entry?.hasPostData && !entry.postData) {
          try { recording.push('capture.requestBody', { requestId, ...(await s.send('Network.getRequestPostData', { requestId })) }); }
          catch { recording.issue(`request body unavailable: ${requestId}`); }
        }
        if (entry?.method === 'HEAD' || [204, 205, 304].includes(entry?.status ?? 0)) return;
        try {
          const body = await responseBody(s, requestId);
          if (!body) throw new Error('body evicted');
          recording.push('capture.body', { requestId, ...body, mimeType: entry?.mimeType });
        } catch { recording.issue(`response body unavailable: ${requestId}`); }
      });
    }
  });
  chrome.debugger.onDetach.addListener((src) => void (src.tabId !== undefined && detach(src.tabId, true)));
  chrome.tabs.onRemoved.addListener((tabId) => void detach(tabId));
}

const GONE = /No resource with given identifier|No data found|not found/i;

async function responseBody(s: CdpSession, requestId: string): Promise<BodyData | null> {
  try {
    return await s.send('Network.getResponseBody', { requestId });
  } catch (e) {
    if (GONE.test(errMsg(e))) return null;
    throw e;
  }
}

type CdpReq = Extract<ExtensionRequest, { op: (typeof CDP_OPS)[number] }>;

export async function handleCdp(req: CdpReq, tabId: number): Promise<unknown> {
  if (req.op === 'watch') {
    return withSession(tabId, async (s) => {
      if (req.captureID) {
        if (s.watching) throw new Error('unwatch this tab before starting a durable recording');
        if (!captureSink) throw new Error('durable capture is not supported by this extension');
        s.capture = createCapture(req.captureID, captureSink);
        s.captureRequests = new Map();
        s.capture.push('capture.scope', { engine: 'cdp', events: ['Network.*', 'Runtime.*', 'Log.*'], bodies: 'request and completed response bodies', unsupported: ['fetch-stream-chunk-timing', 'DOM-history', 'event-listener-history', 'out-of-process-iframe-targets'] });
        await s.capture.flush();
      }
      if (!s.watching) {
        s.watching = true; // before enabling so early events are kept
        try {
          await s.send('Network.enable', { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 2_000_000 });
          await s.send('Runtime.enable');
          await s.send('Log.enable');
        } catch (e) {
          await detach(tabId);
          throw e;
        }
      }
      if (req.reload) await s.send('Page.reload');
      return { tabId, watching: true };
    });
  }
  if (req.op === 'unwatch') {
    const s = sessions.get(tabId);
    if (req.captureID && s?.capture?.captureID !== req.captureID) throw new Error('this watch does not belong to the requested recording');
    let capture;
    if (req.finishCapture && s?.capture) {
      const recording = s.capture; s.capture = undefined;
      try { capture = await recording.finish(); }
      finally { await detach(tabId); }
    } else await detach(tabId);
    return { tabId, watching: false, ...(capture ? { capture } : {}) };
  }
  const s = await watched(tabId);
  if (req.op === 'net' || req.op === 'console') return readLog(req, s);
  if (req.op === 'req') {
    const e = requestEntry(s.net, req.n, tabId);
    const view = { ...e };
    if (e.hasPostData && !e.postData) {
      try {
        view.postData = (await s.send('Network.getRequestPostData', { requestId: e.requestId })).postData;
      } catch {}
    }
    let body: string | undefined;
    if (e.type !== 'WebSocket' && (e.status !== undefined || e.end !== undefined)) {
      const r = await responseBody(s, e.requestId).catch((err) => ({ err: errMsg(err) }));
      body = describeBody(r, e.mimeType);
    }
    return formatDetail(view, { raw: req.raw, body, frames: e.type === 'WebSocket' ? s.net.frames(e.n) : undefined });
  }
  // har
  const entries = s.net.entries();
  const bodies = await harBodies(entries, (e) => e.type !== 'WebSocket', (e) => responseBody(s, e.requestId));
  return buildHar(entries, { raw: req.raw, bodies });
}
