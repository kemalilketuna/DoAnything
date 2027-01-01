import { EVAL_RESULT_CAP } from './protocol.ts';
import { redactHeaders, redactPairs, redactUrl } from './redact.ts';
import type { Headers } from './redact.ts';
import { formatStack, topFrame } from './stack.ts';
import type { Initiator } from './stack.ts';

export const NET_MAX = 1000;
export const WS_FRAMES_MAX = 200;
export const WS_PAYLOAD_MAX = 4096;
export const URL_MAX = 8192; // a page can request megabytes-long URLs; 1000 entries would hold them all

export const capUrl = (u: string): string => (u.length > URL_MAX ? `${u.slice(0, URL_MAX)}… (${u.length} chars)` : u);

export type Timing = { requestTime?: number; sendStart?: number; sendEnd?: number; receiveHeadersEnd?: number };

export type NetEntry = {
  n: number;
  requestId: string;
  method: string;
  url: string;
  type?: string; // CDP ResourceType
  reqHeaders: Headers;
  hasPostData?: boolean;
  postData?: string;
  initiator?: Initiator;
  wallTime?: number; // seconds since epoch
  start: number; // monotonic seconds
  end?: number;
  status?: number;
  statusText?: string;
  mimeType?: string;
  resHeaders?: Headers;
  protocol?: string;
  timing?: Timing;
  size?: number;
  error?: string;
  redirectTo?: number; // n of the entry this one redirected into
  kept?: BodyData; // the response body, taken before the browser drops it (`da record` on Chrome)
  stackRef?: { actor: string; id: number }; // Gecko: where the full initiator stack is read, on demand
};

export type WsFrame = { n: number; dir: 'sent' | 'received'; t: number; opcode: number; payload: string; truncated?: boolean };

type P = any; // CDP params are untrusted JSON; fields are read defensively below

export type NetLog = {
  handle(method: string, params: P): void;
  entries(): NetEntry[];
  get(n: number): NetEntry | undefined;
  frames(n: number, last?: number): WsFrame[];
  clear(): void;
};

export function createNetLog(max = NET_MAX, wsMax = WS_FRAMES_MAX): NetLog {
  let list: NetEntry[] = [];
  let byId = new Map<string, NetEntry>();
  let frames: WsFrame[] = [];
  let counter = 0;

  const add = (e: Omit<NetEntry, 'n'>): NetEntry => {
    const entry: NetEntry = { n: ++counter, ...e };
    list.push(entry);
    byId.set(e.requestId, entry);
    while (list.length > max) {
      const old = list.shift()!;
      if (byId.get(old.requestId) === old) byId.delete(old.requestId);
    }
    return entry;
  };
  const fillResponse = (e: NetEntry, r: P) => {
    e.status = r.status;
    e.statusText = r.statusText;
    e.mimeType = r.mimeType;
    e.resHeaders = { ...(r.headers ?? {}) };
    e.protocol = r.protocol;
    e.timing = r.timing;
  };
  const addFrame = (p: P, dir: WsFrame['dir']) => {
    const e = byId.get(p.requestId);
    if (!e) return;
    const data = String(p.response?.payloadData ?? '');
    frames.push({
      n: e.n, dir, t: p.timestamp, opcode: p.response?.opcode ?? 1,
      payload: data.slice(0, WS_PAYLOAD_MAX), ...(data.length > WS_PAYLOAD_MAX ? { truncated: true } : {}),
    });
    if (frames.length > wsMax) frames.shift();
  };

  const handlers: Record<string, (p: P) => void> = {
    'Network.requestWillBeSent'(p) {
      const prev = byId.get(p.requestId);
      const entry = add({
        requestId: p.requestId, method: p.request.method, url: capUrl(String(p.request.url ?? '')), type: p.type,
        reqHeaders: { ...(p.request.headers ?? {}) }, hasPostData: p.request.hasPostData, postData: p.request.postData,
        initiator: p.initiator, wallTime: p.wallTime, start: p.timestamp,
      });
      if (p.redirectResponse && prev) {
        fillResponse(prev, p.redirectResponse);
        prev.end = p.timestamp;
        prev.redirectTo = entry.n;
      }
    },
    'Network.requestWillBeSentExtraInfo'(p) {
      const e = byId.get(p.requestId);
      if (e) Object.assign(e.reqHeaders, p.headers);
    },
    'Network.responseReceived'(p) {
      const e = byId.get(p.requestId);
      if (!e) return;
      fillResponse(e, p.response);
      if (p.type) e.type = p.type;
    },
    'Network.responseReceivedExtraInfo'(p) {
      const e = byId.get(p.requestId);
      if (e?.resHeaders) Object.assign(e.resHeaders, p.headers);
    },
    'Network.loadingFinished'(p) {
      const e = byId.get(p.requestId);
      if (e) ((e.end = p.timestamp), (e.size = p.encodedDataLength));
    },
    'Network.loadingFailed'(p) {
      const e = byId.get(p.requestId);
      if (e) ((e.end = p.timestamp), (e.error = p.blockedReason ? `${p.errorText} (${p.blockedReason})` : p.canceled ? `${p.errorText} (canceled)` : p.errorText));
    },
    'Network.webSocketCreated'(p) {
      add({ requestId: p.requestId, method: 'GET', url: p.url, type: 'WebSocket', reqHeaders: {}, initiator: p.initiator, start: 0 });
    },
    'Network.webSocketWillSendHandshakeRequest'(p) {
      const e = byId.get(p.requestId);
      if (e) ((e.start = p.timestamp), (e.wallTime = p.wallTime), Object.assign(e.reqHeaders, p.request?.headers));
    },
    'Network.webSocketHandshakeResponseReceived'(p) {
      const e = byId.get(p.requestId);
      if (e) ((e.status = p.response.status), (e.statusText = p.response.statusText), (e.resHeaders = { ...(p.response.headers ?? {}) }));
    },
    'Network.webSocketFrameSent': (p) => addFrame(p, 'sent'),
    'Network.webSocketFrameReceived': (p) => addFrame(p, 'received'),
    'Network.webSocketClosed'(p) {
      const e = byId.get(p.requestId);
      if (e) e.end = p.timestamp;
    },
  };

  return {
    handle: (method, params) => handlers[method]?.(params),
    entries: () => list.slice(),
    get: (n) => list.find((e) => e.n === n),
    frames: (n, last = 50) => frames.filter((f) => f.n === n).slice(-last),
    clear() {
      list = [];
      byId = new Map();
      frames = [];
    },
  };
}

const API_TYPES = new Set(['XHR', 'Fetch', 'WebSocket', 'EventSource']);
export function isApi(e: NetEntry): boolean {
  return API_TYPES.has(e.type ?? '') || (e.type === 'Other' && /json/i.test(e.mimeType ?? ''));
}

export const durationMs = (e: NetEntry): number | undefined => (e.end !== undefined && e.start ? Math.round((e.end - e.start) * 1000) : undefined);

export type NetSummary = { n: number; method: string; url: string; status: number | string; type: string; ms?: number; size?: number; from?: string };

export function summarize(e: NetEntry, raw = false): NetSummary {
  const from = topFrame(e.initiator, raw);
  return {
    n: e.n, method: e.method, url: redactUrl(e.url, raw), status: e.status ?? (e.error ? 'ERR' : '...'), type: e.type ?? '-',
    ...(durationMs(e) !== undefined ? { ms: durationMs(e)! } : {}),
    ...(e.size !== undefined ? { size: e.size } : {}),
    ...(from ? { from } : {}),
  };
}

export function formatLine(s: NetSummary): string {
  return [s.n, s.method, s.status, s.type, s.ms ?? '-', s.size ?? '-', s.url].join('  ') + (s.from ? `  ← ${s.from}` : '');
}

export function select(entries: NetEntry[], opts: { all?: boolean; grep?: string; raw?: boolean } = {}): NetEntry[] {
  const re = opts.grep ? new RegExp(opts.grep, 'i') : undefined;
  return entries.filter((e) => (opts.all || isApi(e)) && (!re || re.test(`${e.method} ${redactUrl(e.url, opts.raw)}`)));
}

export const netLines = (entries: NetEntry[], opts?: { all?: boolean; grep?: string; raw?: boolean }) => select(entries, opts).map((e) => formatLine(summarize(e, opts?.raw))).join('\n');
export const netJson = (entries: NetEntry[], opts?: { all?: boolean; grep?: string; raw?: boolean }) => JSON.stringify(select(entries, opts).map((e) => summarize(e, opts?.raw)));

const cap = (s: string) => (s.length > EVAL_RESULT_CAP ? `${s.slice(0, EVAL_RESULT_CAP)}\n… truncated ${s.length - EVAL_RESULT_CAP} chars` : s);
const pretty = (s: string) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
};

export type BodyData = { body: string; base64Encoded: boolean };
export const TEXTY = /text|json|xml|javascript|html|x-www-form|svg/i;
export const decodeBase64 = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

// The `da req` response-body text for fetched data: null = no longer available, { err } = the fetch failed.
export function describeBody(r: BodyData | { err: string } | null, mimeType?: string): string {
  if (!r) return '(body no longer available)';
  if ('err' in r) return `(body unavailable: ${r.err})`;
  if (!r.base64Encoded) return r.body;
  if (TEXTY.test(mimeType ?? '')) return decodeBase64(r.body);
  return `(binary ${mimeType ?? 'data'}, ${r.body.length} base64 chars omitted)`;
}

// Text for `da req`. `body` is the already-decoded response body (caller handles base64).
export function formatDetail(e: NetEntry, o: { raw?: boolean; body?: string; frames?: WsFrame[] } = {}): string {
  const hdrs = (h: Headers | undefined) => Object.entries(redactHeaders(h, o.raw)).map(([k, v]) => `  ${k}: ${v}`);
  const out = [`${e.method} ${redactUrl(e.url, o.raw)}`, `n: ${e.n}  type: ${e.type ?? '-'}  status: ${e.status ?? e.error ?? '...'} ${e.statusText ?? ''}`.trimEnd()];
  const ms = durationMs(e);
  if (ms !== undefined) out.push(`time: ${ms} ms${e.size !== undefined ? `  size: ${e.size}` : ''}`);
  out.push('request headers:', ...hdrs(e.reqHeaders));
  if (e.postData) out.push('post data:', cap(pretty(redactPairs(e.postData, o.raw))));
  if (e.resHeaders) out.push('response headers:', ...hdrs(e.resHeaders));
  if (o.body !== undefined) out.push('response body:', cap(pretty(redactPairs(o.body, o.raw))));
  const st = formatStack(e.initiator?.stack, 10, o.raw);
  if (st.length) out.push('initiator:', ...st.map((l) => `  ${l}`));
  if (o.frames?.length) out.push('websocket frames:', ...o.frames.map((f) => `  ${f.dir === 'sent' ? '→' : '←'} ${redactPairs(f.payload, o.raw)}${f.truncated ? ' …' : ''}`));
  return out.join('\n');
}
