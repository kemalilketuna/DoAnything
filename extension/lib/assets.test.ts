import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Kv } from '../../shared/store.ts';
import { assetKey, checkSha, checkUrl, fetchAsset, fetchChecked, fetchInstallSource, makeAssets, wantedSha } from './assets.ts';

const memKv = (): Kv & { m: Map<string, unknown> } => {
  const m = new Map<string, unknown>();
  return { m, get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] };
};
const resp = (body: string, url = 'https://cdn.example.org/a.js', type = 'text/javascript; charset=utf-8') => {
  const r = new Response(body, { headers: { 'content-type': type } });
  Object.defineProperty(r, 'url', { value: url });
  return r;
};
const fakeFetch = (body = 'var a=1;', calls: string[] = []) => (async (u: string) => (calls.push(u), resp(body, u))) as unknown as typeof fetch;
const HDR = (lines: string) => `// ==UserScript==\n// @name t\n// @match https://a.com/*\n${lines}\n// ==/UserScript==\nx();`;
const SHA = '6e3e5f6f0b1b7c9c5b3d1d8f3a7c2c0b9d2f4a1e8c7b6a5d4c3b2a1f0e9d8c7b'; // not a real digest

test('url checks', () => {
  assert.throws(() => checkUrl('http://cdn.com/a.js'), /not https/);
  for (const h of ['127.0.0.1', '192.168.1.5', 'localhost', 'nas', 'x.lan', '[::1]']) assert.throws(() => checkUrl(`https://${h}/a.js`), /local/, h);
  assert.equal(checkUrl('https://cdn.jsdelivr.net/a.js').hostname, 'cdn.jsdelivr.net');
});

test('sha suffix', async () => {
  const buf = new TextEncoder().encode('abc');
  const hexd = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const b64 = 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=';
  assert.equal(wantedSha(`https://a.com/x.js#sha256=${hexd}`), hexd);
  assert.equal(wantedSha('https://a.com/x.js'), null);
  await checkSha(hexd.toUpperCase(), buf);
  await checkSha(b64, buf);
  await checkSha(null, buf);
  await assert.rejects(checkSha(SHA, buf), /sha256/);
  await assert.rejects(fetchAsset(`https://cdn.example.org/a.js#sha256=${SHA}`, fakeFetch('abc')), /sha256/);
  assert.equal((await fetchAsset(`https://cdn.example.org/a.js#sha256=${hexd}`, fakeFetch('abc'))).b64, btoa('abc'));
});

test('final url, status and size are checked', async () => {
  const to = (u: string) => (async () => resp('x', u)) as unknown as typeof fetch;
  await assert.rejects(fetchAsset('https://cdn.example.org/a.js', to('http://cdn.example.org/a.js')), /not https/);
  await assert.rejects(fetchAsset('https://cdn.example.org/a.js', to('https://127.0.0.1/a.js')), /local/);
  await assert.rejects(fetchAsset('https://cdn.example.org/a.js', (async () => new Response('', { status: 404 })) as unknown as typeof fetch), /HTTP 404/);
  await assert.rejects(fetchAsset('https://cdn.example.org/a.js', fakeFetch('x'.repeat(2 * 1024 * 1024 + 1))), /over/);
});

test('a redirect is refused, never followed', async () => {
  let opts: RequestInit | undefined;
  const redirecting = (async (_u: string, o: RequestInit) => {
    opts = o;
    if (o.redirect === 'error') throw new TypeError('Failed to fetch');
    return resp('x', 'https://127.0.0.1/a.js');
  }) as unknown as typeof fetch;
  await assert.rejects(fetchAsset('https://cdn.example.org/a.js', redirecting), /cdn\.example\.org\/a\.js: redirects are refused.*final URL/);
  assert.equal(opts?.redirect, 'error');
});

test('install source: local address refused before and after redirects', async () => {
  const calls: string[] = [];
  await assert.rejects(fetchInstallSource('https://localhost/x.user.js', fakeFetch('x', calls)), /local/);
  await assert.rejects(fetchInstallSource('http://cdn.example.org/x.user.js', fakeFetch('x', calls)), /not https/);
  assert.deepEqual(calls, []);
  const via = (to: string) => (async () => resp('x', to)) as unknown as typeof fetch;
  await assert.rejects(fetchInstallSource('https://cdn.example.org/x.user.js', via('https://192.168.1.5/x.user.js')), /local/);
  await assert.rejects(fetchInstallSource('https://cdn.example.org/x.user.js', via('http://cdn.example.org/x.user.js')), /not https/);
  assert.equal(await fetchInstallSource('https://cdn.example.org/x.user.js', via('https://raw.example.org/x.user.js')), 'x');
});

test('update check: local address refused before and after redirects', async () => {
  const calls: string[] = [];
  await assert.rejects(fetchChecked('https://192.168.1.5/x.user.js', fakeFetch('x', calls)), /local/);
  await assert.rejects(fetchChecked('https://cdn.example.org/x.user.js', (async () => resp('x', 'https://localhost/x')) as unknown as typeof fetch), /local/);
  assert.deepEqual(calls, []);
  assert.equal(await (await fetchChecked('https://cdn.example.org/x.user.js', fakeFetch('v', calls))).text(), 'v');
});

test('withAssets: downloading, then cached, lib files in order', async () => {
  const kv = memKv();
  const calls: string[] = [];
  let ready = 0;
  const withAssets = makeAssets(kv, () => ready++, fakeFetch('var a=1;', calls));
  const code = HDR('// @require https://cdn.example.org/a.js\n// @require lib/b.js\n// @resource logo https://cdn.example.org/l.png');
  const files = { 'lib/b.js': 'var b=2;' };
  const first = await withAssets({ id: 's', code, enabled: true }, files);
  assert.match(first.error!, /downloading/);
  assert.equal(first.requires, undefined);
  for (let i = 0; i < 2000 && ready < 2; i++) await new Promise((r) => setTimeout(r, 5)); // the downloads finish in the background
  assert.equal(ready, 2);
  assert.ok(kv.m.has(await assetKey('https://cdn.example.org/a.js')));
  const second = await withAssets({ id: 's', code, enabled: true }, files);
  assert.equal(second.error, undefined);
  assert.deepEqual(second.requires, ['var a=1;', 'var b=2;']);
  assert.equal(second.resources!.logo!.mime, 'text/javascript');
  const n = calls.length;
  await withAssets({ id: 's', code, enabled: true }, files);
  assert.equal(calls.length, n); // never refetched once cached
});

test('withAssets: errors', async () => {
  const kv = memKv();
  const w = makeAssets(kv, () => {}, (async () => new Response('', { status: 500 })) as unknown as typeof fetch);
  const code = HDR('// @require https://cdn.example.org/a.js');
  await w({ id: 's', code, enabled: true });
  let again = await w({ id: 's', code, enabled: true });
  for (let i = 0; i < 2000 && /downloading/.test(again.error ?? ''); i++) { await new Promise((r) => setTimeout(r, 5)); again = await w({ id: 's', code, enabled: true }); }
  assert.match(again.error!, /could not download.*HTTP 500/); // retried only after 60 s
  assert.match((await w({ id: 's', code: HDR('// @require lib/x.js'), enabled: true })).error!, /no such file/);
  assert.match((await w({ id: 's', code: HDR('// @downloadURL https://a.com/s.user.js\n// @require lib/x.js'), enabled: true }, { 'lib/x.js': '' })).error!, /downloadURL/);
  const plain = { id: 's', code: HDR(''), enabled: true };
  assert.equal(await w(plain), plain);
});
