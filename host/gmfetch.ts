// GM_xmlhttpRequest calls allowed only by `@connect *`, made here so the address the socket really connects to can be
// checked (a worker cannot see it, so a name that re-resolves to 10.x would get through). No cookies, no redirects.
import { isLocalHost } from '../shared/gm.ts';
import { errMsg } from '../shared/error.ts';
import { GM_CHUNK, GM_MAX_BODY } from '../shared/protocol.ts';
import type { GmFetchReq, GmFetchResult } from '../shared/protocol.ts';
import { pinnedFetch, resolveAll } from './assets.ts';

const MAX_MS = 120_000;
// What fetch() refuses to send; a script setting one gets it dropped, as in the extension.
const FORBIDDEN = /^(accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|proxy-.*|sec-.*)$/i;

// One byte budget for every body being read or held, so parallel requests cannot exhaust the host's memory.
const BUDGET = 64 * 1024 * 1024;
let used = 0;
const MAX_INFLIGHT = 32;
let inflight = 0;
// fetch spec "bad ports": the browser refuses these on the direct path, so the host path does too (0 never connects).
const BAD_PORTS = new Set([0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const aborts = new Map<string, AbortController>();
const held = new Map<string, { buf: Buffer; timer: NodeJS.Timeout }>();
const refused = (ip: string, host: string) => new Error(`@connect * does not reach private address ${ip}${ip === host ? '' : ` (${host})`}; list the host in @connect to allow it`);

export async function gmFetch(key: string, q: GmFetchReq, fetchImpl: typeof fetch = pinnedFetch, lookup = resolveAll): Promise<GmFetchResult> {
  const u = new URL(q.url);
  if (!/^https?:$/.test(u.protocol)) throw new Error(`only http(s) URLs: ${u.protocol}`);
  if (u.port && BAD_PORTS.has(+u.port)) throw new Error(`port ${u.port} is blocked (fetch spec bad port)`);
  if (inflight >= MAX_INFLIGHT) throw new Error(`too many @connect * requests in flight (${MAX_INFLIGHT}); try again`);
  inflight++;
  let charged = 0;
  const ac = new AbortController();
  aborts.set(key, ac);
  const timer = setTimeout(() => ac.abort(new Error('timed out')), q.timeout > 0 ? Math.min(q.timeout, MAX_MS) : MAX_MS);
  try {
    // An early, clear error; pinnedLookup repeats the check on the addresses actually connected to.
    // Raced against the abort so a resolver that never answers cannot hold the request past its timeout.
    const gone = new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true }));
    gone.catch(() => {});
    const ips = isLocalHost(u.hostname) ? [u.hostname] : await Promise.race([lookup(u.hostname), gone]).catch((e) => {
      throw ac.signal.aborted ? ac.signal.reason : new Error(`request failed: ${errMsg(e)}`);
    });
    const bad = ips.find(isLocalHost);
    if (bad) throw refused(bad, u.hostname);
    const body = q.body?.b64 != null ? Buffer.from(q.body.b64, 'base64') : q.body?.text;
    // The request body counts against the same budget until the request ends.
    const bl = typeof body === 'string' ? Buffer.byteLength(body) : (body?.length ?? 0);
    if (used + bl > BUDGET) throw new Error('too many large @connect * requests at once; try again');
    used += charged = bl;
    const headers = q.headers.filter(([k]) => !FORBIDDEN.test(k));
    const r = await (fetchImpl as (u: string, i: object) => Promise<Response>)(u.href, { method: q.method, headers, body, redirect: 'manual', signal: ac.signal }).catch((e) => {
      const m = /refusing a local address: (\S+) \((\S+)\)/.exec(errMsg(e));
      throw ac.signal.aborted ? ac.signal.reason : m ? refused(m[2]!, m[1]!) : new Error(`request failed: ${errMsg(e)}`);
    });
    // Same rule as the extension's redirect: 'error': a redirect is not followed, the script requests the target itself.
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.has('location')) {
      void r.body?.cancel().catch(() => {});
      throw new Error('request failed (redirects are not followed)');
    }
    const parts: Buffer[] = [];
    let n = 0;
    try {
      for await (const c of r.body ?? []) {
        if ((n += c.length) > GM_MAX_BODY) throw new Error(`response is over ${GM_MAX_BODY} bytes`);
        if ((used += c.length) > BUDGET) throw (void (used -= c.length), new Error('too many large @connect * responses at once; try again'));
        parts.push(Buffer.from(c));
      }
    } catch (e) {
      used -= parts.reduce((a, p) => a + p.length, 0);
      throw ac.signal.aborted ? ac.signal.reason : e;
    }
    const buf = Buffer.concat(parts);
    const chunks = Math.ceil(buf.length / GM_CHUNK);
    if (chunks) held.set(key, { buf, timer: setTimeout(() => free(key), MAX_MS).unref() });
    else used -= buf.length;
    return { status: r.status, statusText: r.statusText, finalUrl: u.href, headers: [...r.headers].map(([k, v]) => `${k}: ${v}`).join('\r\n'), mime: r.headers.get('content-type') ?? '', chunks };
  } finally {
    clearTimeout(timer);
    aborts.delete(key);
    used -= charged;
    inflight--;
  }
}

function free(key: string): void {
  const h = held.get(key);
  if (h) (clearTimeout(h.timer), held.delete(key), (used -= h.buf.length));
}

// The n-th piece of a finished response, base64; the last one frees it.
export function gmChunk(key: string, n: number): string {
  const h = held.get(key);
  if (!h) throw new Error('response is gone');
  const end = (n + 1) * GM_CHUNK;
  if (end >= h.buf.length) free(key);
  return h.buf.subarray(n * GM_CHUNK, end).toString('base64');
}

export function gmAbort(key: string): void {
  aborts.get(key)?.abort(new Error('aborted'));
  free(key);
}
