import { NET_MAX, capUrl, type NetEntry, type NetLog } from '../shared/netlog.ts';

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

// Fed with `network-event` resources: handle('available', resource) and handle('updated', { resourceId, resourceUpdates }).
// requestId is the netEvent actor, which serves headers and bodies on demand.
export function createRdpNetLog(max = NET_MAX): NetLog {
  let list: NetEntry[] = [];
  let byId = new Map<string, NetEntry>(); // resourceId
  let counter = 0;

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
      while (list.length > max) {
        const old = list.shift()!;
        for (const [k, v] of byId) if (v === old) byId.delete(k);
      }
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
    },
  };
}
