import { NET_MAX, capUrl, type NetEntry, type NetLog } from '../shared/netlog.ts';
import type { CallFrame, Initiator, StackTrace } from '../shared/stack.ts';

type P = any; // RDP resources are untrusted JSON; every field is read defensively

// netEvent `cause.type` (nsContentPolicyType names) -> the CDP resource type shared/netlog.ts shows
const TYPE: Record<string, string> = {
  document: 'Document', subdocument: 'Document', script: 'Script', stylesheet: 'Stylesheet', img: 'Image', imageset: 'Image', font: 'Font',
  xhr: 'XHR', fetch: 'Fetch', beacon: 'Ping', ping: 'Ping', media: 'Media', websocket: 'WebSocket', web_manifest: 'Manifest',
};
const num = (v: unknown): number | undefined => { const n = typeof v === 'string' && v ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : undefined; };
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

// [{name, value}] -> record, repeats joined with ", "
export function headerRecord(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(list)) return out;
  for (const h of list) {
    if (typeof h?.name !== 'string') continue;
    const v = String(h.value ?? '');
    out[h.name] = h.name in out ? `${out[h.name]}, ${v}` : v;
  }
  return out;
}

const STACK_FRAMES = 50; // frames of one stack taken from the browser

// Gecko stack frames (positions are 1-based; `asyncCause` opens an async parent) -> the CDP shape shared/stack.ts prints.
export function toStack(frames: unknown): StackTrace | undefined {
  if (!Array.isArray(frames) || !frames.length) return undefined;
  const root: StackTrace = { callFrames: [] };
  let at = root;
  for (const f of frames.slice(0, STACK_FRAMES)) {
    if (!f || typeof f !== 'object' || /^(resource|chrome|moz-src):/.test(str(f.filename) ?? '')) continue; // the browser's own code
    if (str(f.asyncCause) && (at.callFrames.length || at !== root)) at = at.parent = { description: f.asyncCause.slice(0, 100), callFrames: [] };
    const frame: CallFrame = { functionName: (str(f.functionName) ?? '').slice(0, 200), url: capUrl(str(f.filename) ?? ''), lineNumber: (num(f.lineNumber) ?? 1) - 1, columnNumber: (num(f.columnNumber) ?? 1) - 1 };
    at.callFrames.push(frame);
  }
  return root.callFrames.length ? root : undefined;
}
export const scriptInitiator = (frames: unknown): Initiator | undefined => {
  const stack = toStack(frames);
  return stack && { type: 'script', stack };
};

// Fed with `network-event` resources: handle('available', resource), handle('updated', { resourceId, resourceUpdates })
// and handle('stack', { ...network-event-stacktrace resource, actor }), which may come before its request.
// requestId is the netEvent actor, which serves headers and bodies on demand.
export function createRdpNetLog(max = NET_MAX): NetLog {
  let list: NetEntry[] = [];
  let byId = new Map<string, NetEntry>(); // resourceId
  let counter = 0;
  let early = new Map<string, P>(); // stacks whose request has not been announced yet
  const setStack = (e: NetEntry, p: P) => {
    e.initiator = scriptInitiator([p.lastFrame]);
    if (typeof p.actor === 'string' && Number.isSafeInteger(p.resourceId)) e.stackRef = { actor: p.actor, id: p.resourceId };
  };

  const handlers: Record<string, (p: P) => void> = {
    available(p) {
      if (typeof p.actor !== 'string' || p.resourceId === undefined) return;
      const start = (num(p.timeStamp) ?? Date.now()) / 1000;
      const entry: NetEntry = {
        n: ++counter, requestId: p.actor, method: String(p.method ?? 'GET'), url: capUrl(String(p.url ?? '')),
        type: TYPE[String(p.cause?.type)] ?? 'Other', reqHeaders: {}, wallTime: Date.parse(String(p.startedDateTime)) / 1000 || start, start,
      };
      list.push(entry);
      byId.set(String(p.resourceId), entry);
      const id = String(p.stacktraceResourceId ?? p.resourceId), stack = early.get(id);
      if (stack) (early.delete(id), setStack(entry, stack));
      while (list.length > max) {
        const old = list.shift()!;
        for (const [k, v] of byId) if (v === old) byId.delete(k);
      }
    },
    stack(p) {
      if (p.resourceId === undefined || !p.stacktraceAvailable) return;
      const id = String(p.resourceId), e = byId.get(id);
      if (e) return setStack(e, p);
      early.set(id, p);
      if (early.size > max) early.delete(early.keys().next().value!);
    },
    updated(p) {
      const e = byId.get(String(p.resourceId));
      const u = p.resourceUpdates;
      if (!e || !u || typeof u !== 'object') return;
      if (u.requestPostDataAvailable) e.hasPostData = true;
      const status = num(u.status);
      if (status !== undefined) e.status = status;
      if (str(u.statusText) !== undefined) e.statusText = u.statusText;
      if (str(u.mimeType)) e.mimeType = u.mimeType;
      if (str(u.httpVersion)) e.protocol = u.httpVersion;
      const size = num(u.transferredSize) ?? num(u.contentSize);
      if (size !== undefined) e.size = size;
      const total = num(u.totalTime);
      if (total !== undefined) e.end = e.start + total / 1000;
      // blockedReason: 0 when fine, an error name for a failed request (NS_ERROR_UNKNOWN_HOST), a number for a content block
      const blocked = typeof u.blockedReason === 'string' && u.blockedReason ? u.blockedReason : num(u.blockedReason) ? `blocked (reason ${u.blockedReason})` : undefined;
      if (blocked) e.error = blocked;
      if (u.responseEndAvailable || blocked) e.end ??= Date.now() / 1000;
    },
  };

  return {
    handle: (method, params) => {
      try { handlers[method]?.(params ?? {}); } catch {} // malformed resource: drop it
    },
    entries: () => list.slice(),
    get: (n) => list.find((e) => e.n === n),
    frames: () => [], // WebSocket frames are not captured on Gecko
    clear() {
      list = [];
      byId = new Map();
      early = new Map();
    },
  };
}
