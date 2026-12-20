import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pinnedFetch } from './assets.ts';

test('the connection is pinned: the socket refuses a name that resolves to a local address', async () => {
  const { pinnedFetch } = await import('./assets.ts');
  // The lookup the socket itself does: it refuses a name that resolves to a local address.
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

