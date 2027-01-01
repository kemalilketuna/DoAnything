import { errMsg } from '../shared/error.ts';
import { buildHar, harBodies } from '../shared/har.ts';
import { describeBody, formatDetail, type BodyData, type NetEntry } from '../shared/netlog.ts';
import { EVAL_RESULT_CAP, reloaded, type CDP_OPS, type ExtensionRequest } from '../shared/protocol.ts';
import { notWatched, readLog, requestEntry } from '../shared/watchlog.ts';
import { gripText } from './eval.ts';
import { headerRecord, scriptInitiator } from './netlog.ts';
import { tabOf, WATCHED, type Gecko, type Located, type Tab } from './session.ts';
import type { RdpPacket } from './rdp.ts';

type Req = Extract<ExtensionRequest, { op: (typeof CDP_OPS)[number] }>;
const GONE = /noSuchActor|no such actor|not found/i;
const POST_MAX = 1_000_000; // chars of a request body kept in the log view
const TARGETS_MAX = 200; // live frame targets of one tab
export const BODY_MAX = 16_000_000; // chars of a response body read for `da req`

// Resource packets of this tab's watcher -> its net and console logs.
function feed(s: Tab, p: RdpPacket, kind: 'available' | 'updated') {
  for (const [type, list] of Array.isArray(p.array) ? p.array : []) {
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      if (type === 'network-event') s.net.handle(kind, r);
      else if (type === 'network-event-stacktrace') { if (kind === 'available') s.net.handle('stack', { ...r, actor: s.stackActors.get(p.from as string) }); }
      else if (kind === 'available' && (type === 'console-message' || type === 'error-message')) s.con.handle(type, r);
      s.captureFeed?.(type, kind, r);
    }
  }
}

async function startWatch(g: Gecko, s: Tab): Promise<void> {
  if (s.watching) return;
  s.watching = true; // before subscribing so early events are kept
  try {
    const { actor } = await g.request(s.desc, 'getWatcher', { isServerTargetSwitchingEnabled: true });
    s.watcher = actor;
    // network events come from the watcher itself, console messages from the target actors it announces (one per frame, per process)
    const targets = s.targets;
    const mine = (p: RdpPacket) => p.from === actor || targets.has(p.from as string);
    const offs = [
      await g.on('target-available-form', (p) => {
        if (p.from !== actor || typeof p.target?.actor !== 'string') return;
        if (targets.size >= TARGETS_MAX) return; // a page opening frames must not push the top-level target out: later ones are dropped
        targets.set(p.target.actor, p.target.threadActor);
        if (typeof p.target.networkContentActor === 'string') s.stackActors.set(p.target.actor, p.target.networkContentActor);
      }),
      await g.on('target-destroyed-form', (p) => void (p.from === actor && targets.delete(p.target?.actor) && s.stackActors.delete(p.target?.actor))),
      await g.on('resources-available-array', (p) => mine(p) && feed(s, p, 'available')),
      await g.on('resources-updated-array', (p) => mine(p) && feed(s, p, 'updated')),
      await g.on('descriptor-destroyed', (p) => p.from === s.desc && void g.detach(s.tabId)),
    ];
    s.off = () => offs.forEach((f) => f());
    // iframes (also in other processes) get their own target, and with it their console
    await g.request(actor, 'watchTargets', { targetType: 'frame' });
    await g.request(actor, 'watchResources', { resourceTypes: WATCHED });
  } catch (e) {
    await g.detach(s.tabId);
    throw e;
  }
}

// The reply of a netEvent actor request, or null when the actor is gone (evicted, tab navigated away).
async function ask(g: Gecko, e: NetEntry, type: string, to = e.requestId, params?: object): Promise<RdpPacket | null> {
  try {
    return await g.request(to, type, params);
  } catch (err) {
    if (GONE.test(errMsg(err))) return null;
    throw err;
  }
}

export async function responseBody(g: Gecko, e: NetEntry, clip = false): Promise<BodyData | null> {
  const r = await ask(g, e, 'getResponseContent');
  const c = r?.content;
  if (!c || r!.contentDiscarded || c.text === undefined) return null;
  return { body: await g.use((rdp) => gripText(rdp, c.text, clip ? EVAL_RESULT_CAP + 1 : BODY_MAX, clip)), base64Encoded: c.encoding === 'base64' };
}

// Headers and request body are fetched when asked for, not for every request; failures leave the entry as it was.
async function hydrate(g: Gecko, e: NetEntry): Promise<void> {
  const tasks: Promise<unknown>[] = [
    ask(g, e, 'getRequestHeaders').then((r) => void (r && (e.reqHeaders = headerRecord(r.headers)))),
  ];
  if (e.status !== undefined) tasks.push(ask(g, e, 'getResponseHeaders').then((r) => void (r && (e.resHeaders = headerRecord(r.headers)))));
  if (e.hasPostData && !e.postData) {
    tasks.push(ask(g, e, 'getRequestPostData').then(async (r) => {
      const t = r?.postData?.text;
      if (t === undefined) return;
      e.postData = await g.use((rdp) => gripText(rdp, t, POST_MAX)).catch(() => `(request body too large: ${t.length ?? '?'} chars)`);
    }));
  }
  await Promise.allSettled(tasks);
}
// `net` shows the first frame, which comes with the request; `req` reads the rest (gone with the page: the first frame stays).
async function fullStack(g: Gecko, e: NetEntry): Promise<void> {
  if (!e.stackRef) return;
  const r = await ask(g, e, 'getStackTrace', e.stackRef.actor, { resourceId: e.stackRef.id }).catch(() => null);
  e.initiator = scriptInitiator(r?.stacktrace) ?? e.initiator;
}
// A redirect response points (Location) at a later request for that URL; concurrent requests make "the next one" a wrong guess.
export function linkRedirects(entries: NetEntry[]): void {
  const taken = new Set(entries.map((e) => e.redirectTo));
  for (const e of entries) {
    const loc = e.resHeaders && Object.entries(e.resHeaders).find(([k]) => k.toLowerCase() === 'location')?.[1];
    if (!e.status || e.status < 300 || e.status > 399 || !loc || e.redirectTo) continue;
    let to: string;
    try { to = new URL(loc, e.url).href; } catch { continue; }
    const next = entries.find((x) => x.n > e.n && !taken.has(x.n) && x.url === to);
    if (next) ((e.redirectTo = next.n), taken.add(next.n));
  }
}
// Redirect responses are the only ones whose headers `req` needs besides its own entry's: Location ties them to their target.
async function redirects(g: Gecko, entries: NetEntry[]): Promise<void> {
  await Promise.all(entries.filter((e) => e.status && e.status >= 300 && e.status < 400 && !e.resHeaders).map((e) => hydrate(g, e)));
  linkRedirects(entries);
}
const hasResponse = (e: NetEntry) => !e.error && (e.status !== undefined || e.end !== undefined);

export async function handleWatch(g: Gecko, req: Req, loc: Located): Promise<unknown> {
  const { tabId } = loc;
  if (req.op === 'watch') {
    return g.withTab(loc, async (s) => {
      await startWatch(g, s);
      s.keepWatch = true;
      if (req.reload) await reloaded(() => g.chrome(`${tabOf(s.bcid)}.linkedBrowser.browsingContext.currentWindowGlobal.innerWindowId`, 3000), () => g.request(s.desc, 'reloadDescriptor', {}));
      return { tabId, watching: true };
    });
  }
  if (req.op === 'unwatch') {
    const s = g.tabs.get(tabId);
    if (s?.capture) s.keepWatch = false; // the capture goes on until its own stop
    else await g.detach(tabId);
    return { tabId, watching: false };
  }
  const s = g.tabs.get(tabId);
  if (!s?.watching) throw notWatched(tabId);
  return g.withTab(loc, async () => {
    if (req.op === 'net' || req.op === 'console') return readLog(req, s);
    if (req.op === 'req') {
      const e = requestEntry(s.net, req.n, tabId);
      await Promise.all([hydrate(g, e), fullStack(g, e)]);
      await redirects(g, s.net.entries());
      let body: string | undefined;
      if (hasResponse(e)) {
        const r = e.redirectTo ? null : await responseBody(g, e).catch((err) => ({ err: errMsg(err) }));
        body = describeBody(r, e.mimeType);
      }
      return formatDetail(e, { raw: req.raw, body });
    }
    // har
    const entries = s.net.entries();
    await Promise.all(entries.map((e) => hydrate(g, e)));
    linkRedirects(entries);
    const bodies = await harBodies(entries, (e) => !e.redirectTo, (e) => responseBody(g, e, true));
    return buildHar(entries, { raw: req.raw, bodies });
  });
}
