import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SOURCE, readSource, grepSource, keyList, opened, sourceLine, waitExpression, pickScript } from './page.ts';

test('grepSource: short lines are numbered whole', () => {
  assert.equal(grepSource('a\nfoo bar\nc', /foo/), '2: foo bar');
});

test('grepSource: minified lines give a window with line:col', () => {
  const l = `${'x'.repeat(500)}NEEDLE${'y'.repeat(500)}`;
  const out = grepSource(`ok\n${l}`, /NEEDLE/);
  assert.match(out, /^2:501: x{150}NEEDLEy{150}$/);
});

test('grepSource: capped at 50 hits, none gives a message', () => {
  assert.equal(grepSource('a\n'.repeat(80), /a/).split('\n').length, 50);
  assert.equal(grepSource('abc', /zzz/), '(no matches)');
});

test('opened: a complete blank page is not the page asked for', () => {
  assert.equal(opened({ status: 'complete', url: 'about:blank' }, 'https://a/'), false);
  assert.equal(opened({ status: 'loading', url: 'https://a/' }, 'https://a/'), false);
  assert.equal(opened({ status: 'complete', url: 'https://b/' }, 'https://a/'), true); // redirected
  assert.equal(opened({ status: 'complete', url: 'about:blank' }, 'about:blank'), true);
});

test('sourceLine and keyList', () => {
  assert.equal(sourceLine({ id: '1', url: '', endLine: 9 }), '1  (inline)  10 lines');
  assert.equal(sourceLine({ id: '2', url: 'u', length: 5, endLine: 0, sourceMapURL: 'm' }), '2  u  5  map m');
  assert.equal(keyList('x', null), 'x: (blocked)');
  assert.equal(keyList('x', []), 'x: 0');
  assert.equal(keyList('x', ['a', 'b']), 'x: 2 a, b');
});

test('waitExpression embeds the escaped selector and ms', () => {
  const e = waitExpression('a[href="x"]', 1234);
  assert.ok(e.includes('document.querySelector("a[href=\\"x\\"]")'));
  assert.ok(e.includes('setTimeout(() => done(false), 1234)'));
});

test('tabMatches: whole host or parent domain, then a path prefix', async () => {
  const { tabMatches } = await import('./page.ts');
  assert.equal(tabMatches('https://evil.example/?x=bank.com', 'bank.com'), false);
  assert.equal(tabMatches('https://evil.example/bank.com/x', 'bank.com'), false);
  assert.equal(tabMatches('https://evil.example/#bank.com', 'bank.com'), false);
  assert.equal(tabMatches('https://www.bank.com/login', 'bank.com'), true);
  assert.equal(tabMatches('https://github.com/foo/bar?x=1', 'https://github.com/foo'), true);
  assert.equal(tabMatches('https://bank.com.evil.example/', 'bank.com'), false);
  assert.equal(tabMatches('https://evilbank.com/', 'bank.com'), false);
  assert.equal(tabMatches('https://github.com/bar', 'github.com/foo'), false);
  assert.equal(tabMatches('http://localhost:3000/x', 'localhost:3000'), true);
  assert.equal(tabMatches('http://localhost:3000/', 'localhost'), true);
  assert.equal(tabMatches('https://app.example.com:8443/', 'example.com'), true);
  assert.equal(tabMatches('http://localhost:4000/', 'localhost:3000'), false);
  assert.equal(tabMatches('https://a.com/', 'a.com:443'), true);
  assert.equal(tabMatches('http://a.com/', 'a.com:80'), true);
  assert.equal(tabMatches('https://a.com/', 'a.com:80'), false);
  assert.equal(tabMatches('https://github.com/foo', 'github.com/foo'), true);
  assert.equal(tabMatches('https://github.com/foo/', 'github.com/foo'), true);
  assert.equal(tabMatches('https://github.com/foo/bar', 'github.com/foo'), true);
  assert.equal(tabMatches('https://github.com/foobar', 'github.com/foo'), false);
  assert.equal(tabMatches('https://github.com/foo/bar', 'github.com/foo/'), true);
});

test('readSource bounds a huge script before splitting', () => {
  const out = readSource('a\n'.repeat(MAX_SOURCE), undefined, '1:2');
  assert.equal(out, '1: a\n2: a\n... source truncated at 16 MB');
  assert.match(readSource('a\n'.repeat(MAX_SOURCE), 'a'), /\n\.\.\. source truncated at 16 MB$/);
  assert.equal(readSource('a\nb', undefined, '1:2'), '1: a\n2: b');
});

test('pickScript: a whole URL beats a longer one, a URL printed with its secret masked still names its script', () => {
  const all = [{ id: '1', url: 'https://a.com/x.js?token=abc', endLine: 0 }, { id: '2', url: 'https://a.com/x.js', endLine: 0 }];
  assert.equal(pickScript(all, 'https://a.com/x.js').id, '2');
  assert.equal(pickScript(all, 'https://a.com/x.js?token=<redacted 3 chars>').id, '1');
  assert.equal(pickScript(all, '1').id, '1');
  assert.throws(() => pickScript(all, 'x.js'), /ambiguous/);
});
