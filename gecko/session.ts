import path from 'node:path';
import { FIREFOX_EXTENSION_ID } from '../shared/constants.ts';
import { ONE_SHOT_MS, WATCH_MS } from '../shared/protocol.ts';
import type { ExtensionRequest, LocateRequest, LocateResult, Without } from '../shared/protocol.ts';
import { APPS, type App } from './apps.ts';
import { readConfig, targetFor } from './config.ts';
import { chromeConsole, evalIn, evalRaw, evalString, finite, EVAL_MS } from './eval.ts';
import { checkListener, checkSocket, sockHolders, lsofListeners, statSock } from './listener.ts';
import { connectRdp, RdpRefused, type Rdp, type RdpPacket } from './rdp.ts';
import { errMsg } from '../shared/error.ts';
import type { Capture } from '../shared/capture.ts';
import { createConsoleLog } from '../shared/consolelog.ts';
import type { NetLog } from '../shared/netlog.ts';
import { createRdpConsole } from './console.ts';
import { createRdpNetLog } from './netlog.ts';

export const WATCHED = ['network-event', 'network-event-stacktrace', 'console-message', 'error-message'];
// The sessions API stores the value under `extension:<id>:<key>` as JSON (ext-sessions.js getEncodedKey / setTabValue).
const SKEY = `extension:${FIREFOX_EXTENSION_ID}:doanything.locate`;
// The extension leaves the nonce in the tab's session state (sessions.setTabValue), which page script cannot reach, so a
// page can neither block nor see it. Chrome code reads it by browsing context; bcid is a number (finite), the key a constant.
// Failures throw with chrome-side text only (no page data), so locate can show why nothing matched.
// The <browser> of the context: its embedder, else the browser in any window whose context or browserId it is.
export const tabOf = (bcid: number) => `(() => { const id = ${finite(bcid)}; const bc = BrowsingContext.get(id); let el = bc?.top?.embedderElement ?? bc?.embedderElement;
  if (!el && typeof Services !== 'undefined') for (const w of Services.wm.getEnumerator('navigator:browser')) for (const b of w.gBrowser?.browsers ?? []) if (b.browsingContext?.id === id || (bc && b.browserId === bc.browserId)) el = b;
  let t = el?.ownerGlobal?.gBrowser?.getTabForBrowser(el);
  if (!t && typeof Services !== 'undefined') for (const w of Services.wm.getEnumerator(null)) for (const x of w.gBrowser?.tabs ?? []) if (x.linkedBrowser === el || x.linkedBrowser?.browsingContext?.id === id) t = x;
  if (!t) throw new Error('no browser tab for context ' + id + (bc ? '' : ' (no context)') + (el ? ' (browser in ' + el.ownerGlobal?.location?.href + ', gBrowser ' + typeof el.ownerGlobal?.gBrowser + ')' : '')); return t; })()`;
// SessionStore from the tab's window (a browser window has it as a global); the module import is the fallback.
// Newer Firefox serves it from moz-src:///, older from resource:///modules/.
const SS = (t: string) => `(${t}.ownerGlobal?.wrappedJSObject?.SessionStore ?? ${t}.ownerGlobal?.SessionStore ?? (() => { for (const u of ['moz-src:///browser/components/sessionstore/SessionStore.sys.mjs', 'resource:///modules/sessionstore/SessionStore.sys.mjs']) { try { return ChromeUtils.importESModule(u).SessionStore; } catch {} } throw new Error('SessionStore not found'); })())`;
const OLD_EXPR = "globalThis[Symbol.for('doanything.locate')]"; // where v0.3.4 extensions put the nonce
export const readNonce = (bcid: number) => `(() => { const t = ${tabOf(bcid)}; const v = ${SS('t')}.getCustomTabValue(t, '${SKEY}'); if (!v) return undefined; const n = JSON.parse(v); return typeof n === 'string' ? n.slice(0, 256) : undefined; })()`;
const clearNonce = (bcid: number) => `(() => { const t = ${tabOf(bcid)}; ${SS('t')}.deleteCustomTabValue(t, '${SKEY}'); })()`;
// the URL check stays: a descriptor must show the URL the extension saw (hash may change between the reads)
const sameUrl = (a: unknown, b: string) => typeof a === 'string' && a.split('#')[0] === b.split('#')[0];
const CLOSED = /connection closed/i;

// A request of this host to the extension (the relay adds the id).
export type Ask = <T = LocateResult>(req: Without<LocateRequest | Extract<ExtensionRequest, { op: 'device' | 'record' | 'capture' }>, 'id'>) => Promise<T>;
/** Nothing listens: the browser runs without remote control (as opposed to a listener that fails the checks). */
export class RemoteOff extends Error {}

// desc is the tab descriptor actor (stable for the connection); bcid its browsing context, which chrome code looks up.
export type Located = LocateResult & { desc: string; bcid: number };
// While `watching`, `watcher` streams the tab's network and console resources into `net` and `con`; `off` stops that.
export type Tab = {
  tabId: number; desc: string; bcid: number; timer?: ReturnType<typeof setTimeout>;
  procs: Map<number, string>; // pid -> chrome console of that content process; dropped with the tab
  watching: boolean; targets: Map<string, string | undefined>; // frame/worker target actor -> its thread actor, kept by `watch`
  stackActors: Map<string, string>; // frame target actor -> its networkContent actor, which holds request stacks
  net: NetLog; con: ReturnType<typeof createConsoleLog>; watcher?: string; off?: () => void;
  capture?: Capture; // `da capture`: no idle detach until its stop
  keepWatch?: boolean; // `da watch` (or `record`) also runs: the watch stays after the capture
  captureFeed?: (type: string, kind: 'available' | 'updated', resource: any) => void;
};

// shortcut: env override applies to every timer; test-only.
const idleMs = (long: boolean) => {
  const o = Number(process.env.DOANYTHING_GECKO_IDLE_MS);
  return o > 0 ? o : long ? WATCH_MS : ONE_SHOT_MS;
};

export function createGecko(open: () => Promise<Rdp>) {
  let sess: Promise<Rdp> | undefined;
  const tabs = new Map<number, Tab>(); // bounded by open tabs; removed on every detach
  const cache = new Map<number, string>(); // tabId -> descriptor actor
  let endTimer: ReturnType<typeof setTimeout> | undefined;

  const reset = () => {
    sess = undefined;
    for (const s of tabs.values()) (clearTimeout(s.timer), s.capture?.end('the connection to the browser was lost'));
    tabs.clear();
    cache.clear();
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
    if (p) await p.then((r) => r.close()).catch(() => {});
  }

  async function conn(): Promise<Rdp> {
    if (!sess) {
      const p = open();
      sess = p;
      p.catch(() => void (sess === p && (sess = undefined)));
    }
    return sess;
  }
  // Every use of the connection: a dead one is dropped so the next op reconnects; the idle timer restarts.
  async function use<T>(fn: (r: Rdp) => Promise<T>): Promise<T> {
    const r = await conn();
    try {
      return await fn(r);
    } catch (e) {
      if (CLOSED.test(errMsg(e))) reset();
      throw e;
    } finally {
      scheduleEnd();
    }
  }
  const request = (to: string, type: string, params?: object, ms?: number) => use((r) => r.request(to, type, params, ms));
  const on = async (type: string, fn: (p: RdpPacket) => void) => (await conn()).on(type, fn);

  // The tab's page console. After a navigation that switches process the old target is dead, so it is asked for every time.
  const pageConsole = async (desc: string): Promise<string> => (await request(desc, 'getTarget')).frame.consoleActor;
  const evaluate = (s: { desc: string }, expression: string, ms = EVAL_MS) => use(async (r) => evalIn(r, await pageConsole(s.desc), expression, ms));
  // Chrome-privileged code in the parent process (cookies, screenshots, add-on install). Never returns page-controlled code's result.
  const chrome = (expression: string, ms = EVAL_MS) => use(async (r) => evalIn(r, await chromeConsole(r), expression, ms));

  // Chrome-privileged code in a content process (the only place trusted input can be sent from while the window is
  // inactive): the one hosting the tab's top frame, or the one hosting `frame` (a browsing context id of the tab's tree).
  // `body` runs with `w` = that frame's window. The target is asked every time (navigation can switch process); process
  // consoles are kept per pid with the tab.
  const content = (s: Tab, body: string, frame?: number, ms = EVAL_MS) => use(async (r) => {
    const t = (await r.request(s.desc, 'getTarget')).frame;
    let bc = finite(t.browsingContextID), pid = t.processID;
    if (frame !== undefined) {
      bc = finite(frame);
      pid = await evalIn(r, await chromeConsole(r), `BrowsingContext.get(${bc})?.currentWindowGlobal?.osPid`, ms);
      if (typeof pid !== 'number') throw new Error('the frame is gone; retry');
    }
    let con = s.procs.get(pid);
    if (!con) {
      const p = ((await r.request('root', 'listProcesses')).processes ?? []).find((x: any) => x.id === pid);
      if (!p) throw new Error(`the content process ${pid} is gone; retry`);
      if (s.procs.size >= 8) s.procs.clear();
      con = (await r.request(p.actor, 'getTarget')).process.consoleActor as string;
      s.procs.set(pid, con);
    }
    try {
      return await evalIn(r, con, `(() => { let w; for (const x of Services.ww.getWindowEnumerator()) if (x.browsingContext?.id === ${bc}) w = x; if (!w) throw new Error('the frame window was not found in its process'); ${body} })()`, ms);
    } catch (e) {
      s.procs.delete(pid);
      throw new Error(errMsg(e).replace(/^Error: /, ''));
    }
  });

  async function detach(tabId: number): Promise<void> {
    const s = tabs.get(tabId);
    if (!s) return;
    tabs.delete(tabId);
    clearTimeout(s.timer);
    s.off?.();
    s.capture?.end('the tab was closed');
    s.watching = false;
    if (s.watcher && sess) void sess.then((r) => { r.oneway(s.watcher!, 'unwatchResources', { resourceTypes: WATCHED }); r.oneway(s.watcher!, 'unwatchTargets', { targetType: 'frame' }); }).catch(() => {});
    scheduleEnd(); // the logs go with the tab's state, unless a recording holds them
  }

  function touch(s: Tab) {
    clearTimeout(s.timer);
    if (tabs.get(s.tabId) !== s || s.capture) return;
    s.timer = setTimeout(() => void detach(s.tabId), idleMs(s.watching));
    s.timer.unref?.();
  }

  // One tab's state; the descriptor changes only when the tab was re-located.
  function tab(l: Located): Tab {
    let s = tabs.get(l.tabId);
    if (s && s.desc !== l.desc) {
      void detach(l.tabId);
      s = undefined;
    }
    if (!s) {
      s = { tabId: l.tabId, desc: l.desc, bcid: l.bcid, procs: new Map(), watching: false, targets: new Map(), stackActors: new Map(), net: createRdpNetLog(), con: createRdpConsole() };
      tabs.set(l.tabId, s);
      clearTimeout(endTimer);
    }
    s.bcid = l.bcid; // a navigation can replace the browsing context and keep the descriptor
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

  // Asks the extension (stores a nonce in the tab's session state), then finds the tab holding it: descriptors with the same URL only.
  async function locate(tab: number | string, askExtension: (tab: number | string) => Promise<LocateResult>): Promise<Located> {
    const r = await askExtension(tab);
    const { tabs: all } = await request('root', 'listTabs');
    const cands = (Array.isArray(all) ? all : []).filter((t: any) => typeof t?.actor === 'string' && !t.isZombieTab && sameUrl(t.url, r.url));
    // a tab with no value (or no browser tab) never matches; a dead connection does surface
    const why = new Set<string>();
    const old = new Set<string>(); // matched through the page (old extension)
    const has = async (t: any) => {
      try {
        const v = await chrome(readNonce(t.browsingContextID), 3000);
        // shortcut: an extension from v0.3.4 or older still puts the nonce in the page; read that only when the session
        // value is missing (a current extension never writes the page one, so a page cannot block it). Drop after the next release.
        if (v !== undefined) return v === r.nonce;
        const ok = (await use(async (c) => evalString(c, await pageConsole(t.actor), OLD_EXPR, 3000, 256))) === r.nonce;
        if (ok) old.add(t.actor);
        return ok;
      } catch (e) { if (CLOSED.test(errMsg(e))) throw e; why.add(errMsg(e).slice(0, 200)); return false; }
    };
    let hit = cands.find((t: any) => t.actor === cache.get(r.tabId));
    if (hit && !(await has(hit))) hit = undefined;
    if (!hit) {
      cache.delete(r.tabId);
      const found = (await Promise.all(cands.map(async (t: any) => ((await has(t)) ? t : undefined)))).filter(Boolean);
      if (found.length !== 1) throw new Error(`could not match tab ${r.tabId} to a browser tab; reload the tab and retry (remote control reaches only the profile that "da start" opened)${why.size ? ` (${[...why].slice(0, 3).join('; ')})` : ''}`);
      hit = found[0];
    }
    cache.set(r.tabId, hit.actor);
    await chrome(clearNonce(hit.browsingContextID), 3000).catch(() => {});
    if (old.has(hit.actor)) await use(async (c) => evalRaw(c, await pageConsole(hit.actor), `delete ${OLD_EXPR}`, 3000)).catch(() => {});
    return { ...r, desc: hit.actor, bcid: hit.browsingContextID };
  }

  return { locate, withTab, detach, request, on, use, evaluate, content, chrome, shutdown: end, tabs, cache };
}
export type Gecko = ReturnType<typeof createGecko>;

// A TCP port (Windows) is open to every local process, so the holder is always checked; a browser started by hand has no
// recorded binary, and the check only compares the program name, so the app's own .exe name stands in for it.
export const targetError = (target: string | number, app: App, bin: string | undefined, listeners: typeof lsofListeners = lsofListeners): string | undefined => {
  const name = APPS[app].name;
  if (typeof target !== 'number') return checkSocket(target, statSock(target), bin ? sockHolders(target) : '', name, bin ?? '', []);
  return checkListener(listeners(target), target, name, bin ?? path.win32.basename(APPS[app].win.bins[0]!.rel), []);
};

// What `da start` verified at launch, checked again at every connect: the listener is the browser, ours, and private.
export const geckoFor = (app: App): Gecko => createGecko(async () => {
  const name = APPS[app].name, cfg = readConfig(), target = targetFor(app, cfg), bin = cfg[app]?.bin;
  const e = targetError(target, app, bin);
  if (e) throw (typeof target === 'number' ? lsofListeners(target) : statSock(target)) ? new Error(e) : new RemoteOff(e);
  try {
    return await connectRdp(target);
  } catch (err) {
    if (err instanceof RdpRefused) throw new RemoteOff(`${name} is not running with remote control: run "da start ${app} --restart"`);
    throw err;
  }
});
