// @require and @resource files, downloaded once over https and pinned by URL in the store (`asset:<sha256(url)>`), so a
// page load never fetches code. A `#sha256=<hex|base64>` suffix on the URL is checked, as in Tampermonkey.
// `@require lib/<path>` comes from the script's own files. No chrome APIs here: the Kv and fetch are passed in.
// The address actually connected to cannot be checked from an extension: only the URL text is (see DECISIONS).
import { intranetName, isLocalHost } from '../../shared/gm.ts';
import { MAX_FILE, type Kv } from '../../shared/store.ts';
import { isLocalRequire, parseHeader } from '../../shared/userscript.ts';
import { errMsg } from '../../shared/error.ts';
import type { ScriptFile } from '../../shared/protocol.ts';

const RETRY_MS = 60_000;
const MAX_DOWNLOADS = 6;
type Asset = { mime: string; b64: string };

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const toB64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const sha256 = async (b: BufferSource) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
export const assetKey = async (url: string) => 'asset:' + hex(await sha256(new TextEncoder().encode(url)));

// https only and never this machine or its network by a literal address or intranet name; used on the URL and on every final URL.
export function checkUrl(href: string): URL {
  const u = new URL(href);
  if (u.protocol !== 'https:') throw new Error(`not https: ${u.href}`);
  const h = u.hostname.replace(/\.+$/, '').toLowerCase();
  if (isLocalHost(h) || intranetName(h)) throw new Error(`refusing a local address: ${u.hostname}`);
  return u;
}

// The expected digest from a `#sha256=` suffix, or null.
export const wantedSha = (url: string) => /[#&]sha256=([^&]+)/.exec(new URL(url).hash)?.[1] ?? null;
export async function checkSha(want: string | null, buf: Uint8Array): Promise<void> {
  if (!want) return;
  const got = await sha256(buf as BufferSource);
  if (!(/^[0-9a-f]{64}$/i.test(want) ? hex(got) === want.toLowerCase() : toB64(got) === want)) throw new Error('sha256 does not match');
}

async function readBytes(r: Response, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for (const rd = r.body?.getReader(); rd; ) {
    const { done, value } = await rd.read();
    if (done) break;
    n += value.length;
    if (n > max) throw (await rd.cancel().catch(() => {}), new Error(`over ${max} bytes`));
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

export async function fetchAsset(url: string, fetchImpl: typeof fetch = fetch): Promise<Asset> {
  const u = checkUrl(url);
  // An extension cannot read a redirect's Location, so a redirect could reach a local address before r.url is seen: refuse them all.
  const r = await fetchImpl(u.href, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch((e) => {
    throw new Error(`${u.href}: redirects are refused (or the request failed: ${errMsg(e)}); use the final URL in @require/@resource`);
  });
  if (r.url) checkUrl(r.url);
  if (!r.ok) throw (await r.body?.cancel(), new Error(`HTTP ${r.status}`));
  const buf = await readBytes(r, MAX_FILE);
  await checkSha(wantedSha(url), buf);
  return { mime: (r.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim(), b64: toB64(buf) };
}

// The daily update check uses the same rule. The text of a script the install page was opened for. Redirects are followed (raw hosts and shorteners use them), but the
// URL and the final URL must both pass checkUrl, so a page cannot make the extension read a local or LAN address.
export async function fetchChecked(url: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const u = checkUrl(url);
  const r = await fetchImpl(u, { credentials: 'omit', signal: AbortSignal.timeout(15_000) });
  if (r.url) checkUrl(r.url);
  if (!r.ok) throw (await r.body?.cancel(), new Error(`The link answered HTTP ${r.status}.`));
  return r;
}
export const fetchInstallSource = async (url: string, fetchImpl: typeof fetch = fetch) => (await fetchChecked(url, fetchImpl)).text();

// `onReady` fires when a download settles, so the caller can build its state again.
export function makeAssets(kv: Kv, onReady: () => void, fetchImpl: typeof fetch = fetch) {
  const inflight = new Set<string>();
  const failed = new Map<string, { error: string; at: number }>();
  let active = 0;
  const queue: (() => void)[] = [];
  async function download(url: string) {
    if (active >= MAX_DOWNLOADS) await new Promise<void>((r) => queue.push(r));
    else active++;
    try {
      await kv.set(await assetKey(url), await fetchAsset(url, fetchImpl));
    } finally {
      const next = queue.shift();
      next ? next() : active--; // the slot passes straight to the next waiter
    }
  }
  async function read(url: string): Promise<Asset | null> {
    const hit = (await kv.get(await assetKey(url))) as Asset | undefined;
    if (hit) return hit;
    const f = failed.get(url);
    if (f && Date.now() - f.at < RETRY_MS) throw new Error(`could not download ${url}: ${f.error}`);
    if (!inflight.has(url)) {
      inflight.add(url);
      download(url)
        .then(() => failed.delete(url), (e) => failed.set(url, { error: errMsg(e), at: Date.now() }))
        .finally(() => (inflight.delete(url), onReady()));
    }
    return null;
  }

  // The script with `requires` (in @require order, lib/ ones from its files) and `resources`, as buildState reads them;
  // until the downloads are there it carries an error and is not registered.
  return async function withAssets(s: ScriptFile, files: Record<string, string> = {}): Promise<ScriptFile> {
    const p = parseHeader(s.code);
    if (!p.ok || (!p.meta.requires.length && !p.meta.resources.length)) return s;
    try {
      const requires: string[] = [];
      const resources: Record<string, Asset> = {};
      let waiting = false;
      for (const url of p.meta.requires) {
        if (isLocalRequire(url)) {
          // The install page stamps @downloadURL on every script from a link: such a script never reads lib/.
          if (p.meta.downloadURL || p.meta.updateURL) throw new Error(`${url}: only scripts without @downloadURL/@updateURL can load lib/ files`);
          if (files[url] === undefined) throw new Error(`could not read ${url}: the script has no such file`);
          requires.push(files[url]);
          continue;
        }
        const a = await read(url);
        a ? requires.push(new TextDecoder().decode(Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0)))) : (waiting = true);
      }
      for (const r of p.meta.resources) {
        const a = await read(r.url);
        a ? (resources[r.name] = a) : (waiting = true);
      }
      return waiting ? { ...s, error: 'downloading its @require and @resource files' } : { ...s, requires, resources };
    } catch (e) {
      return { ...s, error: errMsg(e) };
    }
  };
}
