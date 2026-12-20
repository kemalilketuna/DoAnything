import { isSensitiveParam, redactHeaders, redactPairs, redactUrl } from './redact.ts';
import type { Headers } from './redact.ts';
import { durationMs, isApi } from './netlog.ts';
import type { BodyData, NetEntry } from './netlog.ts';
import { EVAL_RESULT_CAP } from './protocol.ts';

export type HarBody = { text: string; base64Encoded?: boolean };

const HAR_BODY_BUDGET = 20_000_000; // total body chars in one HAR, keeps the native message small

// Response bodies of the API entries `include` accepts; `fetchBody` is the browser-specific read (null = gone, throw = skip).
export async function harBodies(entries: NetEntry[], include: (e: NetEntry) => boolean, fetchBody: (e: NetEntry) => Promise<BodyData | null>): Promise<Map<number, HarBody>> {
  const bodies = new Map<number, HarBody>();
  let budget = HAR_BODY_BUDGET;
  for (const e of entries) {
    if (!isApi(e) || e.status === undefined || !include(e) || budget <= 0) continue;
    try {
      const r = await fetchBody(e);
      if (!r) continue;
      if (r.base64Encoded && r.body.length > EVAL_RESULT_CAP) continue; // truncating base64 would corrupt it
      const text = r.base64Encoded ? r.body : r.body.slice(0, EVAL_RESULT_CAP);
      budget -= text.length;
      bodies.set(e.n, { text, base64Encoded: r.base64Encoded });
    } catch {} // skip failures
  }
  return bodies;
}

const pairs = (h: Headers) => Object.entries(h).map(([name, value]) => ({ name, value }));
const header = (h: Headers | undefined, name: string) => Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];

export function buildHar(entries: NetEntry[], opts: { raw?: boolean; bodies?: Map<number, HarBody> } = {}) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'DoAnything', version: '1' },
      entries: entries.map((e) => {
        const total = Math.max(0, durationMs(e) ?? 0);
        const t = e.timing;
        const send = t ? Math.max(0, (t.sendEnd ?? 0) - (t.sendStart ?? 0)) : 0;
        const wait = t?.receiveHeadersEnd !== undefined ? Math.max(0, t.receiveHeadersEnd - (t.sendEnd ?? 0)) : total;
        const receive = t?.receiveHeadersEnd !== undefined ? Math.max(0, total - t.receiveHeadersEnd) : 0;
        const body = opts.bodies?.get(e.n);
        const mimeType = e.mimeType ?? header(e.resHeaders, 'content-type') ?? '';
        let query: { name: string; value: string }[] = [];
        try {
          query = [...new URL(e.url).searchParams].map(([name, value]) => ({ name, value: !opts.raw && isSensitiveParam(name) ? `<redacted ${value.length} chars>` : redactUrl(`?x=${encodeURIComponent(value)}`, opts.raw) === `?x=${encodeURIComponent(value)}` ? value : `<redacted ${value.length} chars>` }));
        } catch {}
        const reqMime = header(e.reqHeaders, 'content-type') ?? '';
        return {
          startedDateTime: new Date((e.wallTime ?? 0) * 1000).toISOString(),
          time: send + wait + receive,
          request: {
            method: e.method, url: redactUrl(e.url, opts.raw), httpVersion: e.protocol ?? 'HTTP/1.1', cookies: [],
            headers: pairs(redactHeaders(e.reqHeaders, opts.raw)), queryString: query, headersSize: -1,
            bodySize: e.postData ? e.postData.length : 0,
            ...(e.postData ? { postData: { mimeType: reqMime, text: redactPairs(e.postData, opts.raw) } } : {}),
          },
          response: {
            status: e.status ?? 0, statusText: e.statusText ?? '', httpVersion: e.protocol ?? 'HTTP/1.1', cookies: [],
            headers: pairs(redactHeaders(e.resHeaders, opts.raw)),
            content: { size: e.size ?? 0, mimeType, ...(body ? { text: body.base64Encoded ? body.text : redactPairs(body.text, opts.raw), ...(body.base64Encoded ? { encoding: 'base64' } : {}) } : {}) },
            redirectURL: redactUrl(header(e.resHeaders, 'location') ?? '', opts.raw), headersSize: -1, bodySize: e.size ?? -1,
            ...(e.error ? { _error: e.error } : {}),
          },
          cache: {},
          timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send, wait, receive },
        };
      }),
    },
  };
}
