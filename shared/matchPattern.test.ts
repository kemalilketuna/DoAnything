import test from 'node:test';
import assert from 'node:assert/strict';
import { runsHere, noRegexes, matchPattern as m } from './matchPattern.ts';

test('all_urls', () => {
  assert.ok(m('<all_urls>', 'https://a.com/x'));
  assert.ok(m('<all_urls>', 'file:///tmp/a.html'));
  assert.ok(!m('<all_urls>', 'chrome://extensions/'));
});
test('scheme', () => {
  assert.ok(m('*://a.com/*', 'http://a.com/'));
  assert.ok(m('*://a.com/*', 'https://a.com/x?y=1'));
  assert.ok(!m('*://a.com/*', 'ftp://a.com/'));
  assert.ok(!m('https://a.com/*', 'http://a.com/'));
});
test('host wildcards', () => {
  assert.ok(m('https://*.example.com/*', 'https://example.com/'));
  assert.ok(m('https://*.example.com/*', 'https://a.b.example.com/p'));
  assert.ok(!m('https://*.example.com/*', 'https://notexample.com/'));
  assert.ok(!m('https://example.com/*', 'https://www.example.com/'));
  assert.ok(m('https://*/*', 'https://anything.io/z'));
});
test('paths', () => {
  assert.ok(m('https://a.com/watch*', 'https://a.com/watch?v=1'));
  assert.ok(!m('https://a.com/watch*', 'https://a.com/other'));
  assert.ok(m('https://a.com/a/*/c', 'https://a.com/a/b/c'));
  assert.ok(m('https://a.com/a.b', 'https://a.com/a.b'));
  assert.ok(!m('https://a.com/a.b', 'https://a.com/axb'));
  assert.ok(m('https://a.com/*', 'https://a.com/x#frag'));
});
test('invalid pattern and url', () => {
  assert.ok(!m('nonsense', 'https://a.com/'));
  assert.ok(!m('https://a.com/*', 'not a url'));
});

import { patternsOverlap as ov, runsOn, siteLabel, toPattern } from './matchPattern.ts';
test('toPattern', () => {
  assert.equal(toPattern('news.example.com'), '*://news.example.com/*');
  assert.equal(toPattern(' https://www.a.com/x?y '), '*://www.a.com/*');
  assert.equal(toPattern('*.a.com'), '*://*.a.com/*');
  assert.equal(toPattern('https://a.com/watch*'), 'https://a.com/watch*');
  assert.equal(toPattern('<all_urls>'), '<all_urls>');
  assert.equal(toPattern('localhost'), null);
  assert.equal(toPattern('not a site'), null);
  assert.equal(toPattern(''), null);
});
test('siteLabel', () => {
  assert.equal(siteLabel('*://*/*'), 'every site');
  assert.equal(siteLabel('<all_urls>'), 'every site');
  assert.equal(siteLabel('https://a.com/*'), 'a.com');
  assert.equal(siteLabel('https://a.com/watch*'), 'a.com/watch*');
});
test('patternsOverlap', () => {
  assert.ok(ov('*://a.com/*', 'https://a.com/x*'));
  assert.ok(ov('*://*/*', 'https://a.com/*'));
  assert.ok(ov('*://*.a.com/*', 'https://news.a.com/*'));
  assert.ok(ov('https://news.a.com/*', '*://*.a.com/*'));
  assert.ok(ov('*://*.a.com/*', '*://*.x.a.com/*'));
  assert.ok(!ov('*://a.com/*', '*://b.com/*'));
  assert.ok(!ov('*://*.a.com/*', '*://notA.com/*'));
  assert.ok(!ov('http://a.com/*', 'https://a.com/*'));
});
test('runsOn honours whole-site excludes only', () => {
  const every = { matches: ['*://*/*'], excludeMatches: ['*://a.com/*'] };
  assert.ok(!runsOn(every, '*://a.com/*'));
  assert.ok(runsOn(every, '*://b.com/*'));
  assert.ok(runsOn({ matches: ['*://*/*'], excludeMatches: ['*://a.com/admin*'] }, '*://a.com/*'));
  assert.ok(!runsOn({ matches: ['*://b.com/*'], excludeMatches: [] }, '*://a.com/*'));
});

import { sharedSites } from './matchPattern.ts';
test('sharedSites names the narrower site and respects excludes', () => {
  const every = { matches: ['*://*/*'], excludeMatches: ['*://*.youtube.com/*'] };
  assert.deepEqual(sharedSites(every, { matches: ['https://*.github.com/*'], excludeMatches: [] }), ['https://*.github.com/*']);
  assert.deepEqual(sharedSites({ matches: ['https://*.github.com/*'], excludeMatches: [] }, every), ['https://*.github.com/*']);
  assert.deepEqual(sharedSites(every, { matches: ['*://www.youtube.com/*'], excludeMatches: [] }), []);
  assert.deepEqual(sharedSites({ matches: ['*://a.com/*'], excludeMatches: [] }, { matches: ['*://b.com/*'], excludeMatches: [] }), []);
});

test('globs and runsHere', async () => {
  const { runsHere } = await import('./matchPattern.ts');
  const globMatch = (g: string, url: string) => runsHere({ matches: [], anyOf: true, includeGlobs: [g] }, url);
  assert.ok(globMatch('https://*.a.com/*', 'https://x.a.com/p'));
  assert.ok(!globMatch('https://a.com/?', 'https://a.com/ab'));
  assert.ok(globMatch('*a.com/x.y*', 'https://a.com/x.y?z'));
  assert.ok(!globMatch('*a.com/x.y*', 'https://a.com/xzy'));
  const s = { matches: ['*://*/*'], excludeMatches: [], includeGlobs: ['https://a.com/*'], excludeGlobs: ['*/private*'] };
  assert.ok(runsHere(s, 'https://a.com/x'));
  assert.ok(!runsHere(s, 'https://b.com/x'));
  assert.ok(!runsHere(s, 'https://a.com/private/1'));
});

test('regex includes: anyOf runs on a match or an include, excludes win', async () => {
  const { runsHere, runsOn, shownSites } = await import('./matchPattern.ts');
  const s = { matches: ['https://a.com/*'], excludeMatches: [], includeGlobs: ['https://g.com/*'], includeRegexes: ['/^https:\\/\\/r\\.com\\/x/i'], excludeRegexes: ['/\\/no/'], anyOf: true };
  assert.ok(runsHere(s, 'https://a.com/'));
  assert.ok(runsHere(s, 'https://g.com/p'));
  assert.ok(runsHere(s, 'https://R.com/x/1'));
  assert.ok(!runsHere(s, 'https://r.com/y'));
  assert.ok(!runsHere(s, 'https://a.com/no'));
  assert.ok(runsOn(s, '*://r.com/x*'));
  assert.ok(!runsOn(s, '*://other.com/*'));
  assert.deepEqual(shownSites(s).matches, ['https://a.com/*', 'https://g.com/*', '/^https:\\/\\/r\\.com\\/x/i']);
  // regex-only script has no match entries and is not "every site"
  const r = { matches: [], excludeMatches: [], includeRegexes: ['/foo/'], anyOf: true };
  assert.ok(runsOn(r, '*://foo.com/foo*'));
  assert.ok(!runsOn(r, '*://x.com/*'));
  assert.deepEqual(shownSites(r).matches, ['/foo/']);
});

test('a pathological @include glob or path pattern is answered fast', () => {
  const url = 'https://a.com/' + 'a'.repeat(5000);
  const t = Date.now();
  assert.equal(runsHere({ matches: ['<all_urls>'], includeGlobs: ['*a*a*a*a*a*a*a*a*a*a*b'] }, url), false);
  assert.equal(m('*://a.com/*a*a*a*a*a*a*a*a*a*a*b', url), false);
  assert.equal(runsHere({ matches: ['<all_urls>'], includeGlobs: ['https://a.com/?aa*a'] }, url), true);
  assert.ok(Date.now() - t < 500);
});

test('a pattern port must match; no port matches any port', () => {
  assert.ok(m('https://bank.com:8443/*', 'https://bank.com:8443/a'));
  assert.ok(!m('https://bank.com:8443/*', 'https://bank.com/a'));
  assert.ok(!m('https://bank.com:8443/*', 'https://bank.com:9000/a'));
  assert.ok(m('https://*.bank.com:8443/*', 'https://www.bank.com:8443/'));
  assert.ok(!m('https://*.bank.com:8443/*', 'https://www.bank.com/'));
  assert.ok(m('https://bank.com:443/*', 'https://bank.com/a'));
  assert.ok(m('https://bank.com:*/*', 'https://bank.com:1234/a'));
  assert.ok(m('https://bank.com/*', 'https://bank.com:8443/a'));
});

test('noRegexes: a catastrophic regex never runs in runsHere/runsOn', () => {
  const evil = '/^(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*(.*)*Z/';
  const s = { matches: ['*://a.com/*'], excludeMatches: [], anyOf: true, includeRegexes: [evil], excludeRegexes: [evil] };
  const url = 'https://a.com/' + 'a'.repeat(40);
  const t = Date.now();
  assert.equal(runsHere(noRegexes(s), url), true);
  assert.equal(runsOn(noRegexes(s), '*://a.com/*'), true);
  assert.ok(Date.now() - t < 500);
});
