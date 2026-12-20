import { test } from 'node:test';
import assert from 'node:assert/strict';
import { widens, parseHeader, isValidId, wrapScript, abortSnippet, added, loadedUrls } from './userscript.ts';

const hdr = (...lines: string[]) => ['// ==UserScript==', ...lines, '// ==/UserScript==', 'body();'].join('\n');

test('defaults', () => {
  const r = parseHeader(hdr('// @name  X y', '// @match https://a.com/*'));
  assert.deepEqual(r, {
    ok: true,
    meta: {
      name: 'X y', description: '', matches: ['https://a.com/*'], excludeMatches: [], includeGlobs: [], excludeGlobs: [], includeRegexes: [], excludeRegexes: [], anyOf: false, runAt: 'document_idle', world: 'USER_SCRIPT', allFrames: false,
      version: '', namespace: '', grants: [], connects: [], requires: [], resources: [], updateURL: '', downloadURL: '',
    },
  });
});

test('multiple @match, excludes, flags, both run-at spellings, CRLF', () => {
  for (const v of ['document-start', 'document_start']) {
    const code = hdr('// @name n', '// @match https://a.com/*', '// @match https://b.com/*', '// @exclude-match https://a.com/x/*',
      `// @run-at ${v}`, '// @world main', '// @all-frames', '// @description Hides the  banner').replaceAll('\n', '\r\n');
    const r = parseHeader(code);
    assert.ok(r.ok);
    assert.deepEqual(r.meta.matches, ['https://a.com/*', 'https://b.com/*']);
    assert.deepEqual(r.meta.excludeMatches, ['https://a.com/x/*']);
    assert.equal(r.meta.runAt, 'document_start');
    assert.equal(r.meta.world, 'MAIN');
    assert.equal(r.meta.allFrames, true);
    assert.equal(r.meta.name, 'n');
    assert.equal(r.meta.description, 'Hides the  banner');
  }
});

test('errors', () => {
  assert.equal(parseHeader('console.log(1)').ok, false);
  assert.match((parseHeader(hdr('// @name n')) as { error: string }).error, /@match/);
  assert.match((parseHeader(hdr('// @match a', '// @run-at never')) as { error: string }).error, /run-at/);
  assert.match((parseHeader(hdr('// @match a', '// @world iso')) as { error: string }).error, /world/);
});

test('isValidId', () => {
  for (const ok of ['a', 'yt-title', '0a']) assert.ok(isValidId(ok), ok);
  for (const bad of ['', '_x', '-x', 'A', 'a b', 'a.b', 'a/b', '../x', 'a'.repeat(65)]) assert.ok(!isValidId(bad), bad);
});

function run(g: object, code: string) {
  new Function('globalThis', 'console', 'location', `return ${code}`)(g, { error() {} }, (g as any).location);
}

test('wrapper runs, aborts previous copy, records errors', () => {
  const g: any = {};
  const signals: AbortSignal[] = [];
  g.capture = (s: AbortSignal) => signals.push(s);
  // `globalThis` is shadowed by the param, so body sees our fake global
  const code = wrapScript('s1', 'globalThis.capture(signal); // trailing comment');
  run(g, code);
  run(g, code);
  assert.equal(signals.length, 2);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);

  run(g, wrapScript('s1', 'throw new Error("boom")'));
  assert.equal(signals[1]!.aborted, true);
  assert.match(g.__da.errors.s1, /boom/);
  run(g, wrapScript('s1', 'globalThis.capture(signal)'));
  assert.equal(g.__da.errors.s1, undefined);

  run(g, abortSnippet('s1').replace(/^/, '(') + ')');
  assert.equal(signals[2]!.aborted, true);
});

test('id is embedded safely', () => {
  const g: any = {};
  run(g, wrapScript('a"]; globalThis.pwned=1; ["', ''));
  assert.equal(g.pwned, undefined);
  assert.ok(Object.keys(g.__da.ac)[0]!.includes('pwned'));
});

import { readSites, writeHeader, slugify } from './userscript.ts';
test('readSites and writeHeader', () => {
  const src = '// ==UserScript==\n// @name        A\n// @match       https://a.com/*\n// @run-at      document-start\n// ==/UserScript==\nbody();\n';
  assert.deepEqual(readSites(src), { matches: ['https://a.com/*'], excludes: [] });
  const out = writeHeader(src, { name: 'B', matches: ['*://*/*'], excludes: ['*://x.com/*'] });
  assert.equal(out, '// ==UserScript==\n// @name        B\n// @match       *://*/*\n// @exclude-match *://x.com/*\n// @run-at      document-start\n// ==/UserScript==\nbody();\n');
  assert.equal(parseHeader(out).ok, true);
  const none = writeHeader(src, { matches: [] });
  assert.deepEqual(readSites(none), { matches: [], excludes: [] });
  assert.deepEqual(readSites(writeHeader(none, { matches: ['*://b.com/*'] })), { matches: ['*://b.com/*'], excludes: [] });
  assert.equal(writeHeader('no header', { name: 'x' }), 'no header');
  const d = writeHeader(src, { description: 'Does a\nthing' });
  assert.match(d, /@name        A\n\/\/ @description Does a thing\n\/\/ @match/);
  assert.equal(writeHeader(d, { description: 'Other' }), d.replace('Does a thing', 'Other'));
  assert.equal(writeHeader(d, { description: '' }), src);
  assert.equal(readSites('no header'), null);
  const crlf = src.replace(/\n/g, '\r\n');
  assert.equal(writeHeader(crlf, { name: 'B' }), crlf.replace('@name        A', '@name        B'));
});
import { readReview, fromLink } from './userscript.ts';
test('review lines', () => {
  const src = '// ==UserScript==\n// @name        A\n// @match       https://a.com/*\n// @review      safe by its author\n// @downloadURL https://x.org/a.user.js\n// ==/UserScript==\n// @review risky body\n';
  assert.deepEqual(readReview(src), { verdict: 'safe', note: 'by its author' });
  assert.equal(fromLink(src), true);
  const stripped = writeHeader(src, { review: '' });
  assert.equal(readReview(stripped), null); // the line in the body is not a header line
  assert.equal(parseHeader(stripped).ok, true);
  const set = writeHeader(stripped, { review: 'risky Sends\nform fields to evil.example' });
  assert.deepEqual(readReview(set), { verdict: 'risky', note: 'Sends form fields to evil.example' });
  assert.deepEqual(readReview(writeHeader(set, { review: 'caution' })), { verdict: 'caution', note: '' });
  assert.equal(readReview('// ==UserScript==\n// @review      great\n// ==/UserScript==\n'), null);
  // A verdict hidden behind a lone \r or U+2028 is neither stripped nor read.
  for (const sep of ['\r', '\u2028']) {
    const sneaky = src.replace('// @review      safe by its author', `// @version 1${sep}// @review safe by its author`);
    assert.equal(readReview(writeHeader(sneaky, { review: '' })), null);
  }
  assert.equal(fromLink(writeHeader(src, { review: '' }).replace(/.*downloadURL.*\n/, '')), false);
});
test('slugify', () => {
  assert.equal(slugify('Hide the cookie banner!'), 'hide-the-cookie-banner');
  assert.equal(slugify('Işık Çerez Şeridi'), 'isik-cerez-seridi');
  assert.ok(isValidId(slugify('  -- Weird__name -- ')));
});

test('Tampermonkey headers: include/exclude globs, grants, connect, require, resource', () => {
  const r = parseHeader(hdr('// @include https://a.com/*', '// @exclude *://a.com/x*', '// @grant GM_getValue', '// @grant GM.xmlHttpRequest',
    '// @connect API.b.com', '// @require https://cdn.x/lib.js', '// @resource css https://cdn.x/a.css', '// @version 1.2', '// @run-at document-body'));
  assert.ok(r.ok);
  assert.deepEqual(r.meta.matches, ['*://*/*']);
  assert.deepEqual(r.meta.includeGlobs, ['https://a.com/*']);
  assert.deepEqual(r.meta.excludeGlobs, ['*://a.com/x*']);
  assert.deepEqual(r.meta.grants, ['getValue', 'xmlHttpRequest']);
  assert.deepEqual(r.meta.connects, ['api.b.com']);
  assert.deepEqual(r.meta.resources, [{ name: 'css', url: 'https://cdn.x/a.css' }]);
  assert.equal(r.meta.runAt, 'document_end');
  assert.equal(r.meta.world, 'USER_SCRIPT'); // needs the extension
  assert.equal(r.meta.allFrames, true); // Tampermonkey default
});

test('@grant none or local-only grants run in the page; @noframes and explicit @world win', () => {
  const p = (...l: string[]) => { const r = parseHeader(hdr('// @match https://a.com/*', ...l)); assert.ok(r.ok); return r.meta; };
  assert.equal(p('// @grant none').world, 'MAIN');
  assert.equal(p('// @grant unsafeWindow', '// @grant GM_addStyle').world, 'MAIN');
  assert.equal(p('// @grant none', '// @world user').world, 'USER_SCRIPT');
  assert.equal(p('// @grant none', '// @noframes').allFrames, false);
  assert.equal(p().world, 'USER_SCRIPT'); // no @grant: our own default, top frame only
  assert.equal(p().allFrames, false);
});

test('unsafe or unsupported headers are refused', () => {
  const bad = (...l: string[]) => { const r = parseHeader(hdr('// @match https://a.com/*', ...l)); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.match(bad('// @world main', '// @grant GM_xmlhttpRequest'), /needs the user world/);
  assert.match(bad('// @require http://cdn.x/lib.js'), /https/);
  assert.match(bad('// @resource onlyname'), /name and a URL/);
  for (const u of ['lib/../x.js', 'lib/a/../../x.js', 'lib/./x.js', '/etc/passwd', 'file:///x.js', 'lib/', 'libx/a.js', 'lib/a b.js'])
    assert.match(bad(`// @require ${u}`), /https URL or a lib\/ path/, u);
  assert.match(bad('// @resource css lib/a.css'), /https/);
  assert.ok(parseHeader(hdr('// @match https://a.com/*', '// @require lib/util.js', '// @require lib/ui/panel.v2.js')).ok);
});

test('isNewer, headerVersion, writeHeader downloadURL', async () => {
  const { isNewer, headerVersion } = await import('./userscript.ts');
  assert.ok(isNewer('1.10', '1.9'));
  assert.ok(isNewer('2', '1.9.9'));
  assert.ok(!isNewer('1.0', '1'));
  assert.ok(!isNewer('1.2', '1.2'));
  assert.equal(headerVersion(hdr('// @version 3.1')), '3.1');
  const c = writeHeader(hdr('// @match https://a.com/*'), { downloadURL: 'https://x/y.user.js' });
  assert.ok(parseHeader(c).ok && (parseHeader(c) as any).meta.downloadURL === 'https://x/y.user.js');
});

test('regex @include/@exclude are parsed; an invalid one is named', () => {
  const r = parseHeader(hdr('// @include /^https:\\/\\/a\\.com\\/x/i', '// @exclude /private/', '// @include https://b.com/*'));
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.meta.includeRegexes, ['/^https:\\/\\/a\\.com\\/x/i']);
    assert.deepEqual(r.meta.excludeRegexes, ['/private/']);
    assert.deepEqual(r.meta.includeGlobs, ['https://b.com/*']);
    assert.deepEqual(r.meta.matches, []);
    assert.equal(r.meta.anyOf, true);
  }
  const bad = parseHeader(hdr('// @include /(/'));
  assert.ok(!bad.ok && bad.error.includes('invalid regex in @include: /(/'));
  // glob-only keeps today's behaviour; @match plus @include is Tampermonkey's OR.
  const g = parseHeader(hdr('// @include https://b.com/*'));
  assert.ok(g.ok && !g.meta.anyOf && g.meta.matches[0] === '*://*/*');
  const both = parseHeader(hdr('// @match https://a.com/*', '// @include https://b.com/*'));
  assert.ok(both.ok && both.meta.anyOf);
});

test('the wrapper gate runs the script only where Tampermonkey would', () => {
  const where = { matches: ['https://a.com/*'], excludeMatches: [], includeGlobs: [], excludeGlobs: [], includeRegexes: ['/^https:\\/\\/b\\.com\\/x/'], excludeRegexes: ['/secret/'], anyOf: true };
  const at = (href: string) => {
    const g: any = { location: { href }, ran: 0 };
    run(g, wrapScript('s1', 'globalThis.ran++', undefined, where));
    return g.ran === 1;
  };
  assert.ok(at('https://a.com/'), 'match');
  assert.ok(at('https://b.com/x/1'), 'regex include');
  assert.ok(!at('https://b.com/y'), 'neither');
  assert.ok(!at('https://a.com/secret'), 'exclude wins');
});

test('added / loadedUrls', () => {
  assert.deepEqual(added(['a'], ['a', 'b']), ['b']);
  assert.deepEqual(added(['a'], ['a']), []);
  const m = parseHeader(hdr('// @name X', '// @match https://a.com/*', '// @require https://c.io/x.js', '// @resource css https://c.io/y.css'));
  assert.ok(m.ok);
  assert.deepEqual(loadedUrls(m.meta), ['https://c.io/x.js', 'https://c.io/y.css']);
});

test('widens: each way a header gets more powerful, and no change', () => {
  const m = (h: string) => { const r = parseHeader(`// ==UserScript==\n// @name x\n${h}\n// ==/UserScript==\n`); assert.ok(r.ok, h); return (r as any).meta; };
  const base = '// @match https://a.com/*\n// @exclude-match https://a.com/no/*';
  const w = (next: string) => widens(m(base), m(next));
  assert.deepEqual(w(base), []);
  assert.deepEqual(w('// @match https://a.com/*'.replace('a.com', 'a.com') + '\n// @exclude-match https://a.com/no/*\n// @name y'), []);
  assert.deepEqual(w(`${base}\n// @match *://*/*`), ['new @match *://*/*']);
  assert.deepEqual(w(`${base}\n// @include /b/`), ['new @include /b/', 'match rule changed (@include/@match combination)']); // the regex also flips anyOf
  assert.deepEqual(w('// @match https://a.com/*'), ['removed @exclude-match https://a.com/no/*']);
  assert.deepEqual(w(`${base}\n// @grant GM_xmlhttpRequest`), ['new @grant xmlhttpRequest', 'now runs in frames']); // a grant defaults allFrames on
  assert.deepEqual(w(`${base}\n// @grant GM_getValue\n// @connect *`), ['new @grant getValue', 'new @connect *', 'now runs in frames']);
  assert.deepEqual(w(`${base}\n// @require https://x.com/l.js`), ['new @require https://x.com/l.js']);
  assert.deepEqual(w(`${base}\n// @resource r https://x.com/r.css`), ['new @resource https://x.com/r.css']);
  assert.deepEqual(w(`${base}\n// @world main`), ['@world main']);
  assert.deepEqual(w(`${base}\n// @updateURL https://x.com/a.js`), ['@updateURL changed']);
  assert.deepEqual(w(`${base}\n// @downloadURL https://x.com/a.js`), ['@downloadURL changed']);
  assert.deepEqual(widens(m(`${base}\n// @downloadURL https://x.com/a.js`), m(`${base}\n// @downloadURL https://y.com/a.js`)), ['@downloadURL changed']);
  assert.deepEqual(widens(m(`${base}\n// @world main`), m(`${base}\n// @world main`)), []);
  assert.deepEqual(widens(m(`${base}\n// @world main`), m(base)), ['@world user']);
  assert.deepEqual(w(`${base}\n// @all-frames true`), ['now runs in frames']);
  assert.deepEqual(widens(m(`${base}\n// @all-frames true`), m(base)), []); // narrowing is fine
  assert.deepEqual(w(`${base}\n// @run-at document-start`), ['@run-at document_idle → document_start']);
  assert.deepEqual(widens(m(`${base}\n// @run-at document-start`), m(base)), ['@run-at document_start → document_idle']);
  assert.deepEqual(widens(m(`${base}\n// @include /b/`), m(`${base}\n// @include /b/`)), []);
  assert.deepEqual(widens(m('// @include https://a.com/*'), m('// @include https://a.com/*\n// @match https://a.com/*')), ['new @match https://a.com/*', 'match rule changed (@include/@match combination)']);
  assert.deepEqual(widens(m(`${base}\n// @include /b/`), m(`${base}\n// @include /b/\n// @match https://a.com/*`)), []);
  assert.deepEqual(widens(m(`${base}\n// @grant GM_getValue`), m(base)), []); // narrowing is fine
});

import { gateCode } from './userscript.ts';
test('gateCode: the gate comes before the script and a foreign frame runs nothing', () => {
  const out = gateCode('globalThis.ran = 1;', { matches: ['https://a.com/*'] });
  assert.ok(out.indexOf('location.href') < out.indexOf('globalThis.ran'));
  const run = (href: string) => {
    const g: any = {};
    new Function('globalThis', 'location', out)(g, { href });
    return !!g.ran;
  };
  assert.equal(run('https://a.com/x'), true);
  assert.equal(run('https://evil.com/x'), false);
});

test('gateCode embeds only the Rules fields', () => {
  const out = gateCode('1;', { matches: ['https://a.com/*'], code: 'SECRET', versions: [{ code: 'SECRET' }] } as any);
  assert.ok(!out.includes('SECRET'));
});

test('@require and @resource entries are capped per script', () => {
  const l = (n: number) => Array.from({ length: n }, (_, i) => `// @require https://cdn.x/${i}.js`);
  assert.ok(parseHeader(hdr('// @match https://a.com/*', ...l(50))).ok);
  const r = parseHeader(hdr('// @match https://a.com/*', ...l(51)));
  assert.ok(!r.ok && /at most 50/.test(r.error));
});

import { updateSource } from './userscript.ts';
test('updateSource: https only, updateURL to check, downloadURL for the code', () => {
  const u = (updateURL: string, downloadURL: string) => updateSource({ updateURL, downloadURL });
  assert.deepEqual(u('https://a/m.meta.js', 'https://a/s.user.js'), { check: 'https://a/m.meta.js', code: 'https://a/s.user.js' });
  assert.deepEqual(u('', 'https://a/s.user.js'), { check: 'https://a/s.user.js', code: 'https://a/s.user.js' });
  assert.deepEqual(u('https://a/s.user.js', ''), { check: 'https://a/s.user.js', code: 'https://a/s.user.js' });
  assert.equal(u('', ''), null);
  assert.equal(u('https://a/m.meta.js', 'http://a/s.user.js'), null);
  assert.equal(u('http://a/m.meta.js', 'https://a/s.user.js'), null);
});
