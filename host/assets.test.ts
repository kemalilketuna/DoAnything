import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { download, fitMessage, MAX_NATIVE_MESSAGE, pushMessages, withAssets } from './assets.ts';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const script = (...l: string[]) => ({ id: 's', enabled: true, code: ['// ==UserScript==', '// @match https://a.com/*', ...l, '// ==/UserScript=='].join('\n') });
const served = (files: Record<string, string>, redirects: Record<string, string> = {}) => {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    if (redirects[url]) return new Response(null, { status: 302, headers: { location: redirects[url]! } });
    const body = files[url.split('#')[0]!];
    return new Response(body ?? 'nope', { status: body ? 200 : 404, headers: { 'content-type': 'text/css; charset=utf-8' } });
  }) as typeof fetch;
  return { f, calls };
};
const pub = async () => ['93.184.216.34'];
const settle = () => new Promise<void>((r) => setTimeout(r, 20));

test('downloads once, then serves from the cache in header order', async () => {
  const { f, calls } = served({ 'https://x/a.js': 'A', 'https://x/b.js': 'B', 'https://x/c.css': 'body{}' });
  const s = script('// @require https://x/a.js', '// @require https://x/b.js', '// @resource css https://x/c.css');
  let ready = 0;
  assert.match(withAssets(s, () => ready++, f, pub).error!, /downloading/);
  await settle();
  assert.equal(ready, 3);
  const done = withAssets(s, () => {}, f, pub);
  assert.equal(done.error, undefined);
  assert.deepEqual(done.requires, ['A', 'B']);
  assert.deepEqual(done.resources, { css: { mime: 'text/css', b64: Buffer.from('body{}').toString('base64') } });
  withAssets(s, () => {}, f, pub);
  assert.equal(calls.length, 3); // pinned: never fetched again
});

test('a wrong sha256 or a missing file becomes the script error', async () => {
  const good = crypto.createHash('sha256').update('A').digest('hex');
  const { f } = served({ 'https://x/a.js': 'A' });
  const ok = script(`// @require https://x/a.js#sha256=${good}`);
  const bad = script(`// @require https://x/a.js#sha256=${'0'.repeat(64)}`);
  const gone = script('// @require https://x/missing.js');
  for (const s of [ok, bad, gone]) withAssets(s, () => {}, f, pub);
  await settle();
  assert.deepEqual(withAssets(ok, () => {}, f, pub).requires, ['A']);
  assert.match(withAssets(bad, () => {}, f, pub).error!, /sha256 does not match/);
  assert.match(withAssets(gone, () => {}, f, pub).error!, /HTTP 404/);
});

test('lib/ requires are read fresh from ~/.doanything/lib, never from outside it', () => {
  const lib = path.join(process.env.DOANYTHING_HOME!, 'lib');
  fs.mkdirSync(path.join(lib, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'a.js'), 'A1');
  fs.writeFileSync(path.join(lib, 'ui', 'b.js'), 'B');
  const s = script('// @require lib/a.js', '// @require https://x/r.js', '// @require lib/ui/b.js');
  const { f } = served({ 'https://x/r.js': 'R' });
  const none = (() => assert.fail('no fetch for lib files')) as never;
  return (async () => {
    withAssets(s, () => {}, f, pub);
    await settle();
    assert.deepEqual(withAssets(s, () => {}, none, pub).requires, ['A1', 'R', 'B']);
    fs.writeFileSync(path.join(lib, 'a.js'), 'A2');
    assert.deepEqual(withAssets(s, () => {}, none, pub).requires, ['A2', 'R', 'B']); // not pinned
    assert.match(withAssets(script('// @require lib/gone.js'), () => {}, none, pub).error!, /could not read lib\/gone.js/);
    assert.match(withAssets(script('// @downloadURL https://x/s.user.js', '// @require lib/a.js'), () => {}, none, pub).error!, /only scripts without @downloadURL/);
    fs.writeFileSync(path.join(home, 'secret'), 'S');
    let linked = false;
    try {
      fs.symlinkSync(path.join(home, 'secret'), path.join(lib, 'link.js'));
      linked = true;
    } catch (e: any) {
      if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
    }
    if (linked) assert.match(withAssets(script('// @require lib/link.js'), () => {}, none, pub).error!, /outside the lib folder/);
  })();
});

test('scripts without files pass through untouched', () => {
  const s = script('// @name plain');
  assert.equal(withAssets(s, () => assert.fail(), (() => assert.fail()) as never, pub), s);
});

test('redirects must stay on https and off local addresses; size is capped while reading', async () => {
  const { download } = await import('./assets.ts');
  const { f } = served({ 'https://y/ok.js': 'OK', 'http://y/a.js': 'EVIL' }, { 'https://x/1.js': 'http://y/a.js', 'https://x/2.js': 'https://y/ok.js', 'https://x/3.js': 'https://127.0.0.1/a.js' });
  await assert.rejects(download('https://x/1.js', f, pub), /not https/);
  await assert.rejects(download('https://x/3.js', f, pub), /local address/);
  await assert.rejects(download('https://192.168.1.2/a.js', f, pub), /local address/);
  await download('https://x/2.js', f, pub);
  await assert.rejects(download('https://[::1]/a.js', f, pub), /local address/);
  await assert.rejects(download('https://fcdn.example/none.js', f, pub), /HTTP 404/); // a name, not an IPv6 range
  await assert.rejects(download('https://evil.example/a.js', f, async () => ['10.0.0.7']), /local address: evil.example \(10.0.0.7\)/);
  const big = (async () => new Response('x'.repeat(2 * 1024 * 1024 + 1))) as unknown as typeof fetch;
  await assert.rejects(download('https://x/big.js', big, pub), /over/);
});

test('an over-cap download cancels the body instead of reading on', async () => {
  const { download } = await import('./assets.ts');
  let cancelled = false;
  const body = new ReadableStream({
    pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)),
    cancel: () => void (cancelled = true),
  });
  const endless = (async () => new Response(body)) as unknown as typeof fetch;
  await assert.rejects(download('https://x/endless.js', endless, pub), /over/);
  assert.ok(cancelled);
});

test('the connection is pinned: the socket refuses a name that resolves to a local address', async () => {
  const { pinnedFetch } = await import('./assets.ts');
  // download() would already refuse `localhost` by name; this is the lookup the socket itself does after that check.
  await assert.rejects(pinnedFetch('https://localhost:1/a.js', {}), /local address: localhost/);
});

test('pinnedFetch: no compression asked for, a gzip reply is decoded anyway, other encodings refused', async () => {
  const { pinnedFetch } = await import('./assets.ts');
  const https = await import('node:https');
  const zlib = await import('node:zlib');
  // https.request is stubbed: a test server would be local, which pinnedLookup refuses by design.
  const { PassThrough } = await import('node:stream');
  const http = await import('node:http');
  const real = https.default.request;
  const realHttp = http.default.request;
  const ended: unknown[] = [];
  const seen: Record<string, unknown>[] = [];
  const reply = (encoding: string, body: Buffer) =>
    ((_: string, opts: { headers: Record<string, unknown> }, cb: (r: unknown) => void) => {
      seen.push(opts.headers);
      const res = Object.assign(new PassThrough(), { statusCode: 200, rawHeaders: ['content-encoding', encoding] });
      queueMicrotask(() => (cb(res), res.end(body)));
      const req = { on: () => req, end: (b: unknown) => ended.push(b) };
      return req;
    }) as never;
  try {
    https.default.request = reply('gzip', zlib.gzipSync('hello'));
    assert.equal(await (await pinnedFetch('https://x/a.js', {})).text(), 'hello');
    assert.equal(seen[0]!['accept-encoding'], 'identity');
    https.default.request = reply('br', Buffer.from('x'));
    await assert.rejects(pinnedFetch('https://x/a.js', {}), /unsupported content-encoding: br/);
    // http too, with a method, headers (any case, over the defaults) and a body: what GM requests need
    http.default.request = reply('identity', Buffer.from('plain'));
    assert.equal(await (await pinnedFetch('http://x/a', { method: 'POST', headers: [['User-Agent', 'me']], body: 'b' })).text(), 'plain');
    assert.deepEqual([seen.at(-1)!['user-agent'], ended.at(-1)], ['me', 'b']);
  } finally {
    https.default.request = real;
    http.default.request = realHttp;
  }
});

test('pinnedFetch: an invalid status or header value rejects instead of throwing out of the response callback', async () => {
  const { pinnedFetch } = await import('./assets.ts');
  const http = await import('node:http');
  const { PassThrough } = await import('node:stream');
  const real = http.default.request;
  const reply = (statusCode: number, rawHeaders: string[]) =>
    ((_: string, __: unknown, cb: (r: unknown) => void) => {
      queueMicrotask(() => cb(Object.assign(new PassThrough(), { statusCode, rawHeaders })));
      const req = { on: () => req, end: () => {} };
      return req;
    }) as never;
  try {
    for (const code of [999, 100, 199, 600]) {
      http.default.request = reply(code, []);
      await assert.rejects(pinnedFetch('http://x/a', {}), /invalid HTTP status/);
    }
    http.default.request = reply(200, ['x-bad', 'a\u0100']);
    await assert.rejects(pinnedFetch('http://x/a', {}), TypeError);
  } finally {
    http.default.request = real;
  }
});

test('a script too large for one native message goes without its code', () => {
  const small = script();
  assert.equal(fitMessage(small), small);
  const big = { ...script('// @version 1'), code: script().code + '\n' + 'x'.repeat(MAX_NATIVE_MESSAGE), versions: { active: 1, list: [] } };
  const out = fitMessage(big);
  assert.equal(out.code, '');
  assert.equal(out.versions, undefined);
  assert.match(out.error!, /KB; the limit is 900 KB/);
  const many = { ...big, versions: { active: 1, list: Array.from({ length: 20_000 }, (_, i) => ({ id: i, at: i, code: 'x'.repeat(100) })) } } as never;
  assert.ok(Buffer.byteLength(JSON.stringify(fitMessage(many))) < MAX_NATIVE_MESSAGE);
});

test('a push is split into partial messages under the cap, in order', () => {
  assert.deepEqual(pushMessages([]), [{ op: 'scripts', scripts: [] }]);
  const s = (id: string) => ({ id, enabled: true, code: 'x'.repeat(40) });
  const one = Buffer.byteLength(JSON.stringify(s('a'))) + 1;
  const msgs = pushMessages([s('a'), s('b'), s('c')], one * 2);
  assert.deepEqual(msgs.map((m) => [m.scripts.map((x) => x.id), m.partial]), [[['a', 'b'], true], [['c'], undefined]]);
  assert.equal(pushMessages([s('a')], 1).length, 1, 'a script over the cap still goes alone, never an empty message before it');
});

test('downloads run at most 6 at a time', async () => {
  let now = 0, peak = 0;
  const f = (async () => {
    peak = Math.max(peak, ++now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
    return new Response('x');
  }) as typeof fetch;
  await Promise.all(Array.from({ length: 20 }, (_, i) => download(`https://x/${i}.js`, f, pub)));
  assert.equal(peak, 6);
});
