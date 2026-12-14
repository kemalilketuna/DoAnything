// @require and @resource files: downloaded once over https into ~/.doanything/cache and pinned there by URL,
// so a page load never fetches code. A `#sha256=<hex|base64>` suffix on the URL is checked, as in Tampermonkey.
// `@require lib/<path>` is read from ~/.doanything/lib on every push instead, so splitting a script into files stays live.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { isLocalHost } from '../shared/gm.ts';
import { isLocalRequire, parseHeader } from '../shared/userscript.ts';
import { libFile, MAX_FILE } from './store.ts';
import type { Push, ScriptFile } from '../shared/protocol.ts';
import { homeDir } from '../shared/home.ts';
import { errMsg } from '../shared/error.ts';

// Native messaging caps one host->extension message at 1 MB; a script and its files travel in one.
export const MAX_NATIVE_MESSAGE = 900_000;
// Chrome closes the native port on a message over 1 MB, and every reconnect would push it again. A script that alone does not
// fit goes without its code and files: an empty editor has nothing to save over the file on disk.
export function fitMessage(s: ScriptFile): ScriptFile {
  const n = Buffer.byteLength(JSON.stringify(s));
  if (n <= MAX_NATIVE_MESSAGE) return s;
  return { id: s.id, enabled: s.enabled, code: '', error: `script and its files are ${Math.round(n / 1000)} KB; the limit is ${MAX_NATIVE_MESSAGE / 1000} KB` };
}
// One push as native messages under the cap (each script already passed fitMessage). Every message but the last is
// `partial`; an empty list is still one message, which tells the extension there are no scripts.
export function pushMessages(scripts: ScriptFile[], max = MAX_NATIVE_MESSAGE): Push[] {
  const batches: ScriptFile[][] = [[]];
  let size = 0;
  for (const s of scripts) {
    const n = Buffer.byteLength(JSON.stringify(s)) + 1;
    if (size + n > max && batches.at(-1)!.length) (batches.push([]), (size = 0));
    batches.at(-1)!.push(s);
    size += n;
  }
  return batches.map((b, i) => (i < batches.length - 1 ? { op: 'scripts', scripts: b, partial: true } : { op: 'scripts', scripts: b }));
}
const RETRY_MS = 60_000;

const cacheDir = () => path.join(homeDir(), 'cache');
const cached = (url: string) => path.join(cacheDir(), crypto.createHash('sha256').update(url).digest('hex'));
const inflight = new Set<string>();
const failed = new Map<string, { error: string; at: number }>();

// https only, on every hop, and never this machine or its network by a literal address.
async function checkUrl(u: URL, lookup: (h: string) => Promise<string[]>): Promise<void> {
  if (u.protocol !== 'https:') throw new Error(`not https: ${u.href}`);
  const ips = isLocalHost(u.hostname) ? [u.hostname] : await lookup(u.hostname).catch(() => []);
  const bad = ips.find(isLocalHost);
  if (bad) throw new Error(`refusing a local address: ${u.hostname}${bad === u.hostname ? '' : ` (${bad})`}`);
}
export const resolveAll = async (h: string) => (await dns.lookup(h, { all: true })).map((a) => a.address);

// The check above gives a clear error early; this one runs on the addresses the socket actually connects to, so a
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

// At most MAX_DOWNLOADS run at once; the rest wait their turn.
const MAX_DOWNLOADS = 6;
let active = 0;
const queue: (() => void)[] = [];
export async function download(url: string, fetchImpl: typeof fetch = pinnedFetch, lookup = resolveAll): Promise<void> {
  if (active >= MAX_DOWNLOADS) await new Promise<void>((r) => queue.push(r));
  else active++;
  try {
    await downloadNow(url, fetchImpl, lookup);
  } finally {
    const next = queue.shift();
    next ? next() : active--; // the slot passes straight to the next waiter
  }
}
async function downloadNow(url: string, fetchImpl: typeof fetch, lookup: typeof resolveAll): Promise<void> {
  const u = new URL(url);
  let at = u;
  let r: Response;
  for (let hop = 0; ; hop++) {
    await checkUrl(at, lookup);
    r = await fetchImpl(at.href, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const next = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null;
    if (!next) break;
    await r.body?.cancel(); // frees the socket now, not when the timeout fires
    if (hop >= 5) throw new Error('too many redirects');
    at = new URL(next, at);
  }
  if (!r.ok) throw (await r.body?.cancel(), new Error(`HTTP ${r.status}`));
  const buf = await readCapped(r, MAX_FILE, () => new Error(`over ${MAX_FILE} bytes`));
  const want = /[#&]sha256=([^&]+)/.exec(u.hash)?.[1];
  if (want) {
    const got = crypto.createHash('sha256').update(buf);
    const ok = /^[0-9a-f]{64}$/i.test(want) ? got.digest('hex') === want.toLowerCase() : got.digest('base64') === want;
    if (!ok) throw new Error('sha256 does not match');
  }
  fs.mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
  const file = cached(url);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.writeFileSync(file + '.type', (r.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim(), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Only from inside the lib folder: symlinks are resolved first, so one pointing elsewhere is refused.
function readLocal(name: string): Buffer {
  try {
    const f = libFile(name);
    if (fs.statSync(f).size > MAX_FILE) throw new Error(`over ${MAX_FILE} bytes`);
    return fs.readFileSync(f);
  } catch (e) {
    throw new Error(`could not read ${name}: ${errMsg(e)}`);
  }
}

// Adds a script's files from the cache. Missing ones start downloading and `onReady` fires when each settles;
// until then the script carries an error and is not registered.
export function withAssets(s: ScriptFile, onReady: () => void, fetchImpl: typeof fetch = pinnedFetch, lookup = resolveAll): ScriptFile {
  const p = parseHeader(s.code);
  if (!p.ok || (!p.meta.requires.length && !p.meta.resources.length)) return s;
  const read = (url: string): Buffer | null => {
    try {
      return fs.readFileSync(cached(url));
    } catch {}
    const f = failed.get(url);
    if (f && Date.now() - f.at < RETRY_MS) throw new Error(`could not download ${url}: ${f.error}`);
    if (!inflight.has(url)) {
      inflight.add(url);
      download(url, fetchImpl, lookup)
        .then(() => failed.delete(url), (e) => failed.set(url, { error: errMsg(e), at: Date.now() }))
        .finally(() => (inflight.delete(url), onReady()));
    }
    return null;
  };
  try {
    const requires: string[] = [];
    const resources: NonNullable<ScriptFile['resources']> = {};
    let waiting = false;
    for (const url of p.meta.requires) {
      // The install page stamps @downloadURL on every script from a link: such a script never reads lib/.
      if (isLocalRequire(url) && (p.meta.downloadURL || p.meta.updateURL)) throw new Error(`${url}: only scripts without @downloadURL/@updateURL can load lib/ files`);
      const b = isLocalRequire(url) ? readLocal(url) : read(url);
      b ? requires.push(b.toString('utf8')) : (waiting = true);
    }
    for (const r of p.meta.resources) {
      const b = read(r.url);
      if (b) resources[r.name] = { mime: fs.readFileSync(cached(r.url) + '.type', 'utf8'), b64: b.toString('base64') };
      else waiting = true;
    }
    if (waiting) return { ...s, error: 'downloading its @require and @resource files' };
    const size = Buffer.byteLength(JSON.stringify({ ...s, requires, resources }));
    if (size > MAX_NATIVE_MESSAGE) return { ...s, error: `script and its @require/@resource files are ${Math.round(size / 1000)} KB; the limit is ${MAX_NATIVE_MESSAGE / 1000} KB` };
    return { ...s, requires, resources };
  } catch (e) {
    return { ...s, error: errMsg(e) };
  }
}
