import { ONE_SHOT_MS, WATCH_MS } from '../shared/protocol.ts';
import type { LocateResult } from '../shared/protocol.ts';
import { createBidiConsole } from './console.ts';
import { createBidiNetLog } from './netlog.ts';
import { APPS, type App } from './apps.ts';
import { portFor, readConfig } from './config.ts';
import { checkListener, lsofListeners } from './listener.ts';
import { openSession, type Bidi, type BidiEvent } from './bidi.ts';
import { errMsg } from '../shared/error.ts';
import { createCapture, type Capture, type CaptureSink } from '../shared/capture.ts';

const COLLECTOR_BYTES = 20_000_000;
const EVENTS = ['network.beforeRequestSent', 'network.responseStarted', 'network.responseCompleted', 'network.fetchError', 'log.entryAdded'];
export const LOCATE_EXPR = "globalThis[Symbol.for('doanything.locate')]";
const CLEAR_EXPR = "delete globalThis[Symbol.for('doanything.locate')]";
// the nonce is page-visible, so a match must also show the URL the extension saw (hash may change between the reads)
const sameUrl = (a: unknown, b: string) => typeof a === 'string' && a.split('#')[0] === b.split('#')[0];

export type Located = LocateResult & { context: string };
export type Tab = {
  tabId: number;
  context: string;
  watching: boolean;
  net: ReturnType<typeof createBidiNetLog>;
  con: ReturnType<typeof createBidiConsole>;
  timer?: ReturnType<typeof setTimeout>;
  subscription?: string;
  collector?: string;
  capture?: Capture;
};
type Opened = { bidi: Bidi; end(): Promise<void> };

// shortcut: env override applies to every timer; test-only.
const idleMs = (long: boolean) => {
  const o = Number(process.env.DOANYTHING_BIDI_IDLE_MS);
  return o > 0 ? o : long ? WATCH_MS : ONE_SHOT_MS;
};

export function createGecko(open: () => Promise<Opened>, captureSink?: CaptureSink) {
  let sess: Promise<Opened> | undefined;
  const tabs = new Map<number, Tab>(); // bounded by open tabs; removed on every detach
  const cache = new Map<number, string>(); // tabId -> context
  const parent = new Map<string, string>(); // child context -> parent; entries live until contextDestroyed, so bounded by open frames
  const top = (c: unknown) => { let x = c; for (let i = 0; i < 32 && parent.has(x as string); i++) x = parent.get(x as string); return x; };
  let endTimer: ReturnType<typeof setTimeout> | undefined;

  const reset = () => {
    sess = undefined;
    for (const s of tabs.values()) { clearTimeout(s.timer); s.capture?.issue('BiDi connection/reset ended before recording was stopped'); }
    tabs.clear();
    cache.clear();
    parent.clear();
  };
  function scheduleEnd() {
    clearTimeout(endTimer);
    if (!sess || tabs.size) return;
    endTimer = setTimeout(() => void end(), idleMs(true));
    endTimer.unref?.();
  }
  async function end() {
    clearTimeout(endTimer);
    const p = sess;
    reset();
    if (p) await p.then((s) => s.end()).catch(() => {});
  }

  function dispatch(e: BidiEvent) {
    const ctx = e.params?.context ?? e.params?.source?.context; // log.entryAdded carries it in source
    if (e.method === 'browsingContext.contextCreated') {
      if (typeof ctx === 'string' && typeof e.params?.parent === 'string') parent.set(ctx, e.params.parent);
      return;
    }
    if (e.method === 'browsingContext.contextDestroyed') {
      parent.delete(ctx);
      for (const [id, c] of cache) if (c === ctx) cache.delete(id);
      for (const s of [...tabs.values()]) if (s.context === ctx) void detach(s.tabId);
      return;
    }
    for (const s of tabs.values()) {
      if (!s.watching || s.context !== top(ctx)) continue;
      s.capture?.push(e.method, e.params);
      s.net.handle(e.method, e.params);
      s.con.handle(e.method, e.params);
      const capture = s.capture;
      if (capture && s.collector && e.method === 'network.responseCompleted') {
        const p = e.params, request = p?.request?.request;
        if (typeof request !== 'string') { capture.issue('response event had no request ID'); continue; }
        capture.track(async () => {
          const response = p?.response ?? {};
          for (const dataType of ['request', 'response'] as const) {
            if (dataType === 'request' && !(p.request?.bodySize > 0)) continue;
            if (dataType === 'response' && (p.request?.method === 'HEAD' || [204, 205, 304].includes(response.status) || (response.status >= 300 && response.status < 400))) continue;
            try {
              const r = await send('network.getData', { dataType, request, collector: s.collector }, 30_000);
              if (typeof r?.bytes?.value !== 'string') throw new Error('body bytes unavailable');
              const body = { body: r.bytes.value, base64Encoded: r.bytes.type === 'base64', mimeType: response.mimeType };
              capture.push('capture.body', { requestId: request, dataType, ...body });
            } catch (e) { capture.issue(`body unavailable: ${dataType} ${request}: ${errMsg(e).slice(0, 200)}`); }
          }
        });
      }
    }
  }

  async function bidi(): Promise<Bidi> {
    if (!sess) {
      // one global subscription so closed tabs drop their cache and state
      const p = open().then(async (s) => {
        s.bidi.on(dispatch);
        await s.bidi.send('session.subscribe', { events: ['browsingContext.contextCreated', 'browsingContext.contextDestroyed'] }).catch(() => {});
        return s;
      });
      sess = p;
      p.catch(() => void (sess === p && (sess = undefined)));
    }
    return (await sess).bidi;
  }
  async function send<T = any>(method: string, params?: object, timeout?: number): Promise<T> {
    const b = await bidi();
    try {
      return await b.send(method, params, timeout);
    } catch (e) {
      if (/connection closed/i.test(errMsg(e))) reset();
      throw e;
    } finally {
      scheduleEnd();
    }
  }

  async function detach(tabId: number): Promise<void> {
    const s = tabs.get(tabId);
    if (!s) return;
    tabs.delete(tabId);
    clearTimeout(s.timer);
    s.watching = false;
    if (s.capture) {
      const capture = s.capture; s.capture = undefined;
      capture.issue('watch detached before record-stop');
      try { await capture.finish(); } catch {}
    }
    s.net.clear();
    s.con.clear();
    const { subscription, collector } = s;
    s.subscription = s.collector = undefined;
    if (sess) {
      if (subscription) await send('session.unsubscribe', { subscriptions: [subscription] }).catch(() => {});
      if (collector) await send('network.removeDataCollector', { collector }).catch(() => {});
    }
    scheduleEnd();
  }

  function touch(s: Tab) {
    clearTimeout(s.timer);
    if (tabs.get(s.tabId) !== s) return;
    s.timer = setTimeout(() => void detach(s.tabId), idleMs(s.watching));
    s.timer.unref?.();
  }

  // One tab's state; the context changes only when the tab was re-located.
  function tab(l: Located): Tab {
    let s = tabs.get(l.tabId);
    if (s && s.context !== l.context) {
      void detach(l.tabId);
      s = undefined;
    }
    if (!s) {
      s = { tabId: l.tabId, context: l.context, watching: false, net: createBidiNetLog(), con: createBidiConsole() };
      tabs.set(l.tabId, s);
      clearTimeout(endTimer);
    }
    touch(s);
    return s;
  }

  // One-shot ops: state kept (idle timer restarts) after fn.
  async function withTab<T>(l: Located, fn: (s: Tab) => Promise<T>): Promise<T> {
    const s = tab(l);
    try {
      return await fn(s);
    } finally {
      if (tabs.get(s.tabId) === s) touch(s);
    }
  }

  async function startWatch(s: Tab, captureID?: string, metadataOnly = false): Promise<void> {
    if (captureID) {
      if (s.watching) throw new Error('unwatch this tab before starting a durable recording');
      if (!captureSink) throw new Error('durable capture is not available in this host');
      s.capture = createCapture(captureID, captureSink);
      const unsupported = ['websocket-frames', 'live-stream-chunks', 'DOM-history', 'event-listener-history'];
      if (metadataOnly) unsupported.push('request-bodies', 'response-bodies');
      s.capture.push('capture.scope', {
        engine: 'bidi', events: EVENTS, bodies: metadataOnly ? 'omitted by request' : 'request and completed response bodies', unsupported,
      });
      await s.capture.flush();
    }
    if (s.watching) return;
    s.watching = true; // before subscribing so early events are kept
    try {
      if (!metadataOnly) {
        s.collector = (await send('network.addDataCollector', { dataTypes: ['response', 'request'], maxEncodedDataSize: COLLECTOR_BYTES, contexts: [s.context] })).collector;
      }
      s.subscription = (await send('session.subscribe', { events: EVENTS, contexts: [s.context] })).subscription;
      const { contexts } = await send('browsingContext.getTree', { root: s.context }); // frames that already exist
      (function walk(c: any) { for (const k of Array.isArray(c?.children) ? c.children : []) { if (typeof k?.context === 'string' && typeof c.context === 'string') parent.set(k.context, c.context); walk(k); } })(contexts?.[0]);
    } catch (e) {
      await detach(s.tabId);
      throw e;
    }
    touch(s);
  }

  // The context holding the nonce, or undefined when none or several do.
  async function scan(nonce: string, url: string): Promise<string | undefined> {
    const { contexts } = await send('browsingContext.getTree', { maxDepth: 0 });
    const hits = await Promise.all((Array.isArray(contexts) ? contexts : []).map(async (c: any) => {
      try {
        const r = await send('script.evaluate', { expression: LOCATE_EXPR, target: { context: c.context }, awaitPromise: false });
        return r?.type === 'success' && r.result?.value === nonce && sameUrl(c.url, url) ? String(c.context) : undefined;
      } catch { return undefined; } // pages scripts cannot reach (about:, extension pages) never match
    }));
    const found = hits.filter((c): c is string => !!c);
    return found.length === 1 ? found[0] : undefined;
  }
  const clearNonce = (context: string) => send('script.evaluate', { expression: CLEAR_EXPR, target: { context }, awaitPromise: false }).catch(() => {});

  // Asks the extension (sets a nonce in the page), then finds the context holding it.
  async function locate(tab: number | string, askExtension: (tab: number | string) => Promise<LocateResult>): Promise<Located> {
    const r = await askExtension(tab);
    const fail = () => new Error(`could not match tab ${r.tabId} to a browsing context; reload the tab and retry`);
    let context: string | undefined;
    const cached = cache.get(r.tabId);
    if (cached) {
      try {
        const v = await send('script.evaluate', { expression: LOCATE_EXPR, target: { context: cached }, awaitPromise: false });
        if (v?.type === 'success' && v.result?.value === r.nonce) {
          const t = await send('browsingContext.getTree', { root: cached, maxDepth: 0 });
          if (sameUrl(t?.contexts?.[0]?.url, r.url)) context = cached;
        }
      } catch (e) {
        if (!/no such frame/i.test(errMsg(e))) throw e;
      }
      if (!context) cache.delete(r.tabId);
    }
    if (!context) {
      context = await scan(r.nonce, r.url);
      if (!context) throw fail();
      cache.set(r.tabId, context);
    }
    await clearNonce(context);
    return { ...r, context };
  }

  return { locate, withTab, startWatch, detach, send, shutdown: end, tabs, cache };
}
export type Gecko = ReturnType<typeof createGecko>;

// A script result's value; a page exception becomes the error, with its message.
export function unwrap(r: any): any {
  if (r?.type === 'exception') throw new Error(r.exceptionDetails?.exception?.value ?? r.exceptionDetails?.text ?? 'script error');
  return r?.result?.value;
}
export const evaluate = (g: Gecko, context: string, expression: string) =>
  g.send('script.evaluate', { expression, target: { context }, awaitPromise: true, resultOwnership: 'none' }).then(unwrap);

export const geckoFor = (app: App, captureSink?: CaptureSink): Gecko => createGecko(async () => {
  const cfg = readConfig(), port = portFor(app, cfg), bin = cfg[app]?.bin;
  // Only the port recorded by `da start` is checked against its recorded binary; a hand-set port has none to compare.
  const e = bin && checkListener(lsofListeners(port), port, APPS[app].name, bin, []);
  if (e) throw new Error(e);
  return openSession(`ws://127.0.0.1:${port}/session`, APPS[app].name);
}, captureSink);
