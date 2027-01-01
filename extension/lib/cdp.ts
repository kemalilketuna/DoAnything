import type { Capture } from '../../shared/capture.ts';
import { createConsoleLog } from '../../shared/consolelog.ts';
import { DEVICES, userAgentOverride } from '../../shared/device.ts';
import type { Held } from '../../shared/device.ts';
import { errMsg } from '../../shared/error.ts';
import { buildHar, harBodies } from '../../shared/har.ts';
import { createNetLog, describeBody, formatDetail, isApi } from '../../shared/netlog.ts';
import type { BodyData } from '../../shared/netlog.ts';
import { noMatch } from '../../shared/page.ts';
import { CDP_OPS, ONE_SHOT_MS, reloaded, WATCH_MS } from '../../shared/protocol.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { notWatched, readLog, requestEntry } from '../../shared/watchlog.ts';
import type { Recording } from './recording.ts';

const CDP_TIMEOUT_MS = 8000;
const BAR_MS = 500;
const ASYNC_DEPTH = 8; // async parents kept per stack (setTimeout, promises): without them a request's initiator stops at the callback

export type CdpSession = {
  tabId: number;
  watching: boolean;
  device?: Held; // `da device`: the attach is held (no idle detach) until off, Cancel or the tab closes
  awake?: boolean; // `da awake`: held the same way
  left?: () => void; // removes the listener that ends `both` with its page
  rec?: Recording; // coverage or trace running: keeps the Debugger on and the session as long as a watch
  capture?: Capture; // `da capture`: no idle detach until its stop
  captureOff?: () => void; // removes its listener
  keepWatch?: boolean; // `da watch` (or `record`) also runs: the watch stays after the capture
  listeners: Set<(method: string, params: any) => void>; // temporary hooks for one-shot calls
  listen(fn: (method: string, params: any) => void): () => void; // returns the remover
  net: ReturnType<typeof createNetLog>;
  con: ReturnType<typeof createConsoleLog>;
  timer?: ReturnType<typeof setTimeout>;
  queue?: Promise<unknown>; // withSession calls on this tab, one at a time
  send<T = any>(method: string, params?: object): Promise<T>;
};

// The device mode of a tab, and `da awake`, outlive the service worker (not the browser or an extension reload, which drop the attach too).
const deviceKey = (tabId: number) => `device:${tabId}`;
const storedDevice = async (tabId: number) => (await chrome.storage.session.get(deviceKey(tabId)))[deviceKey(tabId)] as Held | undefined;
const forgetDevice = (tabId: number) => chrome.storage.session.remove(deviceKey(tabId));
const awakeKey = (tabId: number) => `awake:${tabId}`;
const storedAwake = async (tabId: number) => !!(await chrome.storage.session.get(awakeKey(tabId)))[awakeKey(tabId)];
const forgetAwake = (tabId: number) => chrome.storage.session.remove(awakeKey(tabId));
const held = (s: CdpSession) => !!s.device || !!s.awake;

const sessions = new Map<number, CdpSession>(); // bounded by open tabs; entries removed on every detach
const attaching = new Map<number, Promise<CdpSession>>();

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

// Turning the Debugger off also drops the async stacks a watch relies on.
export async function debuggerOff(s: CdpSession): Promise<void> {
  await s.send('Debugger.disable').catch(() => {});
  if (s.watching) await asyncStacks(s);
}
const asyncStacks = (s: CdpSession) => s.send('Runtime.setAsyncCallStackDepth', { maxDepth: ASYNC_DEPTH }).catch(() => {});

// Why a watch or recording ended without being asked to: the next command says it, or it looks as if it was never started.
export const ended = new Map<number, string>();
const ENDED = { canceled_by_user: "Chrome's debugging bar was closed (Cancel)", target_closed: 'Chrome closed the page it was attached to', idle: 'it was left unused for too long' };
function cut(tabId: number, reason: keyof typeof ENDED): void {
  const s = sessions.get(tabId);
  if (s?.watching || s?.rec) ended.set(tabId, `${new Date().toTimeString().slice(0, 8)}: ${ENDED[reason] ?? reason}`);
}
export const cutNote = (tabId: number) => (ended.has(tabId) ? ` (it was cut off at ${ended.get(tabId)}; what it recorded is lost)` : '');

async function touch(s: CdpSession): Promise<void> {
  clearTimeout(s.timer);
  const ms = await idleMs(s.watching || !!s.rec);
  if (sessions.get(s.tabId) !== s) return; // detached meanwhile
  clearTimeout(s.timer);
  if (s.capture || (held(s) && !s.watching && !s.rec)) return;
  s.timer = setTimeout(() => (cut(s.tabId, 'idle'), void release(s.tabId)), ms);
}

// Ends watching and a recording (unwatch, or their idle time). The debugger is detached unless device mode or awake still needs it.
async function release(tabId: number): Promise<void> {
  const s = sessions.get(tabId);
  if (!s || !held(s)) return detach(tabId);
  clearTimeout(s.timer);
  const off = [...(s.watching ? ['Network', 'Runtime', 'Log'] : []), ...(s.rec ? ['Debugger'] : [])];
  s.watching = false;
  for (const domain of off) await s.send(`${domain}.disable`).catch(() => {});
  s.rec?.stop();
  s.rec = undefined;
  s.net = createNetLog(); // new ones, not emptied: a recording may hold these
  s.con = createConsoleLog();
}

// After `da capture stop`: only a watch of its own stays.
export async function endWatch(s: CdpSession): Promise<void> {
  s.captureOff?.();
  s.capture = s.captureOff = undefined;
  if (!s.keepWatch) await release(s.tabId);
}
// The host is gone, and the files with it.
export function dropCaptures(): void {
  for (const s of sessions.values()) if (s.capture) void (s.capture.end(), endWatch(s));
}

// Drops timer, buffers and map entry; the debugger is detached unless Chrome already did it.
export async function detach(tabId: number, alreadyDetached = false): Promise<void> {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  clearTimeout(s.timer);
  s.watching = false;
  s.capture?.end(ended.get(tabId)?.slice(10) ?? 'the tab was closed or the debugger detached');
  s.listeners.clear();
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
      // Read after the attach: a Cancel that woke the worker has cleared it by now. Applied before anyone gets the session.
      const device = await storedDevice(tabId);
      const awake = await storedAwake(tabId);
      if (device || awake) {
        try {
          if (device) await applyDevice(s, device);
          if (awake) await focusEmulation(s, (s.awake = true));
        } catch (e) {
          await forgetDevice(tabId);
          await forgetAwake(tabId);
          await chrome.debugger.detach({ tabId }).catch(() => {});
          throw e;
        }
      }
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

// Width media queries, pointer/hover, maxTouchPoints, meta viewport, user agent and client hints of a phone or tablet.
// The height is capped to the tab's, so the whole screen of the device is in view.
// `both` keeps the tab's own size (its frames have the widths) and ends when the page, and the frames with it, goes away.
async function applyDevice(s: CdpSession, device: Held): Promise<string> {
  let out: string = device;
  if (device === 'both') {
    s.left?.();
    s.left = s.listen((method, params) => {
      if (method === 'Page.frameNavigated' && !params.frame.parentId && s.device === 'both') void endEmulation(s.tabId);
    });
    await s.send('Page.enable');
  } else {
    const { width, height, scale } = DEVICES[device];
    // shortcut: a fixed wait for the debugging bar of a fresh attach to take its height off the tab; Chrome sends no event for it.
    await new Promise((r) => setTimeout(r, BAR_MS));
    const size = { width, height: Math.min(height, (await chrome.tabs.get(s.tabId)).height || height) };
    await s.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: scale, mobile: true, screenWidth: width, screenHeight: height, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
    out = `${device} ${size.width}x${size.height}`;
  }
  const ua = (navigator as Navigator & { userAgentData: { brands: []; getHighEntropyValues(h: string[]): Promise<{ fullVersionList: [] }> } }).userAgentData;
  const { fullVersionList } = await ua.getHighEntropyValues(['fullVersionList']);
  await s.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s.send('Emulation.setUserAgentOverride', userAgentOverride(device, navigator.userAgent, ua.brands, fullVersionList));
  s.device = device;
  return out;
}

const focusEmulation = (s: CdpSession, enabled: boolean) => s.send('Emulation.setFocusEmulationEnabled', { enabled });

// For one action or measurement: a background tab is visible, focused and draws. Afterwards as before (`da awake` keeps it so).
export async function focused<T>(s: CdpSession, fn: () => Promise<T>): Promise<T> {
  await focusEmulation(s, true);
  try {
    return await fn();
  } finally {
    if (!s.awake) await focusEmulation(s, false).catch(() => {});
  }
}

// `da awake`: the same until off, Cancel or the tab closes.
export async function setAwake(tabId: number, on: boolean): Promise<string> {
  if (on) {
    await withSession(tabId, async (s) => {
      await focusEmulation(s, true);
      s.awake = true;
      await chrome.storage.session.set({ [awakeKey(tabId)]: true });
    });
    return 'awake';
  }
  const was = await storedAwake(tabId);
  await forgetAwake(tabId);
  await attaching.get(tabId)?.catch(() => {});
  if (was || sessions.get(tabId)?.awake) {
    await withSession(tabId, async (s) => { // attaches again when an earlier worker left it on
      s.awake = false;
      await focusEmulation(s, false);
      if (!held(s) && !s.watching && !s.rec) await detach(tabId);
    });
  }
  return 'off';
}

// Every override gone; detaches unless watch, coverage or awake holds the session.
async function clearDevice(s: CdpSession): Promise<void> {
  s.device = undefined;
  s.left?.();
  s.left = undefined;
  try {
    await s.send('Emulation.clearDeviceMetricsOverride');
    await s.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await s.send('Emulation.setUserAgentOverride', { userAgent: '' });
    // A never-shown tab lays out again only when a frame is produced, so innerWidth would stay narrow: focus emulation forces one.
    await focused(s, () => new Promise((r) => setTimeout(r, 300)));
  } catch {
    await forgetAwake(s.tabId);
    return detach(s.tabId); // detaching drops every override
  }
  if (!held(s) && !s.watching && !s.rec) await detach(s.tabId);
}

export async function emulate(tabId: number, device: Held): Promise<string> {
  await forgetDevice(tabId); // a new attach must not apply the old mode first
  return withSession(tabId, async (s) => {
    try {
      const out = await applyDevice(s, device);
      await chrome.storage.session.set({ [deviceKey(tabId)]: device });
      return out;
    } catch (e) {
      await clearDevice(s); // no half-emulated tab
      throw e;
    }
  });
}

// Back to the real screen; returns the mode that was on.
export async function endEmulation(tabId: number): Promise<Held | undefined> {
  const was = await storedDevice(tabId);
  await forgetDevice(tabId);
  await attaching.get(tabId)?.catch(() => {});
  if (sessions.get(tabId)?.device) await withSession(tabId, clearDevice);
  else if (was && !sessions.has(tabId)) { // left by an earlier worker
    if (await storedAwake(tabId)) await withSession(tabId, async () => {});
    else await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  return was;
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

// The tab's current logs, for `da record`, which keeps them past the end of the watch.
export const logsOf = (tabId: number): Pick<CdpSession, 'net' | 'con'> | undefined => {
  const s = sessions.get(tabId);
  return s?.watching ? { net: s.net, con: s.con } : undefined;
};

async function watched(tabId: number): Promise<CdpSession> {
  const s = sessions.get(tabId);
  if (!s?.watching) throw notWatched(tabId, cutNote(tabId));
  await touch(s);
  return s;
}

export function initCdp(): void {
  chrome.debugger.onEvent.addListener((src, method, params) => {
    const s = src.tabId !== undefined ? sessions.get(src.tabId) : undefined;
    if (s) for (const fn of [...s.listeners]) fn(method, params);
    if (!s?.watching) return;
    s.net.handle(method, params);
    s.con.handle(method, params);
  });
  // Cancel on the debugging bar, or the tab going away, ends device mode and awake too.
  const gone = (tabId: number, alreadyDetached: boolean) => (void forgetDevice(tabId), void forgetAwake(tabId), void detach(tabId, alreadyDetached));
  chrome.debugger.onDetach.addListener((src, reason) => void (src.tabId !== undefined && (cut(src.tabId, reason), gone(src.tabId, true))));
  chrome.tabs.onRemoved.addListener((tabId) => (gone(tabId, false), ended.delete(tabId)));
  // A restarted worker attaches again to the tabs in device mode or awake, which applies it again.
  void chrome.storage.session.get(null).then((all) => {
    for (const key of Object.keys(all)) if (/^(device|awake):/.test(key)) void withSession(Number(key.split(':')[1]), async () => {}).catch(() => chrome.storage.session.remove(key));
  });
}

const KEEP_BODIES = 50, KEEP_CHARS = 200_000;
// Chrome drops the bodies of a page when the tab goes on to another site. A recording is read after that, so the answers of
// failed API calls are taken as they come. Returns the remover.
export function keepFailedBodies(tabId: number): () => void {
  const s = sessions.get(tabId);
  let left = KEEP_BODIES;
  return s?.listen((method, p) => {
    if (method !== 'Network.loadingFinished') return;
    const e = s.net.entries().findLast((x) => x.requestId === p.requestId);
    if (!e || !isApi(e) || (e.status ?? 0) < 400 || left <= 0) return;
    left--;
    void responseBody(s, p.requestId).then((b) => { if (b && b.body.length <= KEEP_CHARS) e.kept = b; }, () => {});
  }) ?? (() => {});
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
      const bodies = s.capture ? { maxTotalBufferSize: 200_000_000, maxResourceBufferSize: 20_000_000 } : { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 2_000_000 };
      if (s.watching && s.capture) await s.send('Network.enable', bodies); // takes the new sizes
      if (!s.watching) {
        s.watching = true; // before enabling so early events are kept
        try {
          await s.send('Network.enable', bodies);
          await s.send('Runtime.enable');
          await asyncStacks(s);
          await s.send('Log.enable');
        } catch (e) {
          await release(tabId);
          throw e;
        }
        ended.delete(tabId);
      }
      s.keepWatch = true;
      if (req.reload) await reloaded(async () => (await s.send('Page.getFrameTree')).frameTree.frame.loaderId, () => s.send('Page.reload'));
      return { tabId, watching: true };
    });
  }
  if (req.op === 'unwatch') {
    ended.delete(tabId);
    const s = sessions.get(tabId);
    if (s?.capture) s.keepWatch = false; // the capture goes on until its own stop
    else await release(tabId);
    return { tabId, watching: false };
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
      const r = await responseBody(s, e.requestId).then((b) => b ?? e.kept ?? null).catch((err) => ({ err: errMsg(err) }));
      body = describeBody(r, e.mimeType);
    }
    return formatDetail(view, { raw: req.raw, body, frames: e.type === 'WebSocket' ? s.net.frames(e.n) : undefined });
  }
  // har
  const entries = s.net.entries();
  const bodies = await harBodies(entries, (e) => e.type !== 'WebSocket', (e) => responseBody(s, e.requestId));
  return buildHar(entries, { raw: req.raw, bodies });
}
