// What the host's own fetch needs (GM_xmlhttpRequest with `@connect *`, host/gmfetch.ts): a fetch that refuses local
// addresses on the socket it connects to, and a capped body read.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { isLocalHost } from '../shared/gm.ts';

// Native messaging caps one host->extension message at 1 MB.
export const MAX_NATIVE_MESSAGE = 900_000;
export const resolveAll = async (h: string) => (await dns.lookup(h, { all: true })).map((a) => a.address);

// Runs on the addresses the socket actually connects to, so a
// name that re-resolves to a local address between the two (DNS rebinding) is still refused.
const pinnedLookup = ((host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) =>
  dns.lookup(host, { ...opts, all: true }).then((addrs) => {
    const bad = addrs.find((a) => isLocalHost(a.address));
    if (bad) return cb(new Error(`refusing a local address: ${host} (${bad.address})`));
    if (!addrs.length) return cb(new Error(`no address for ${host}`));
    opts.all ? cb(null, addrs) : cb(null, addrs[0]!.address, addrs[0]!.family);
  }, cb)) as unknown as LookupFunction;

// fetch with no redirects followed, over a socket whose address passed pinnedLookup (http too: GM requests). Asks for no
// compression, as node:https does not undo it; a server that compresses anyway is decoded when it is gzip or deflate.
export const pinnedFetch = ((href: string, init: { signal?: AbortSignal; method?: string; headers?: [string, string][]; body?: string | Uint8Array }) =>
  new Promise<Response>((resolve, reject) => {
    const headers = { 'accept-encoding': 'identity', 'user-agent': 'DoAnything', ...Object.fromEntries((init.headers ?? []).map(([k, v]) => [k.toLowerCase(), v])) };
    (href.startsWith('http:') ? http : https)
      // A fresh plain agent: an env proxy agent would connect to the proxy and skip pinnedLookup's address check.
      .request(href, { method: init.method, lookup: pinnedLookup, signal: init.signal, headers, agent: href.startsWith('http:') ? new http.Agent() : new https.Agent() }, (res) => {
       // Anything thrown here (bad status, bad header value) would otherwise be uncaught and end the host.
       try {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        const status = res.statusCode ?? 502;
        if (status < 200 || status > 599) throw new Error(`invalid HTTP status ${status}`);
        const statusText = res.statusMessage ?? '';
        if (status === 204 || status === 205 || status === 304) return void (res.resume(), resolve(new Response(null, { status, statusText, headers })));
        const enc = (headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
        if (enc !== 'identity' && enc !== 'gzip' && enc !== 'deflate') return void (res.destroy(), reject(new Error(`unsupported content-encoding: ${enc}`)));
        let body = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        if (enc !== 'identity') body = body.pipeThrough(new DecompressionStream(enc) as unknown as TransformStream<Uint8Array, Uint8Array>);
        resolve(new Response(body, { status, statusText, headers }));
       } catch (e) {
        res.destroy();
        reject(e);
       }
      })
      .on('error', reject)
      .end(init.body);
  })) as typeof fetch;

// Reads a body of at most `max` bytes, whatever content-length says; over it the body is cancelled and tooBig() thrown.
export async function readCapped(r: Response, max: number, tooBig: () => Error): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of r.body ?? []) {
    n += c.length;
    if (n > max) {
      await r.body?.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}
