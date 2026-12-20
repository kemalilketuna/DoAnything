import test from 'node:test';
import assert from 'node:assert/strict';
import { buildState, diffRegs } from './registry.ts';

const hdr = (m: string, extra = '') => `// ==UserScript==\n// @name N\n// @match ${m}\n${extra}// ==/UserScript==\nbody();`;

test('buildState: enabled+valid only; errors reported', () => {
  const { regs, infos } = buildState([
    { id: 'ok', code: hdr('https://a.com/*', '// @world main\n'), enabled: true },
    { id: 'off', code: hdr('https://a.com/*'), enabled: false },
    { id: 'bad', code: 'nope', enabled: true },
  ]);
  assert.deepEqual(regs.map((r) => [r.id, r.world]), [['ok', 'MAIN']]);
  assert.equal(infos.length, 3);
  assert.ok(infos.find((i) => i.id === 'bad')!.error);
  assert.equal(infos.find((i) => i.id === 'off')!.name, 'N');
});

test('diffRegs', () => {
  const mk = (id: string, m: string) => buildState([{ id, code: hdr(m), enabled: true }]).regs[0]!;
  const a = mk('a', 'https://a.com/*');
  const b = mk('b', 'https://b.com/*');
  const c = mk('c', 'https://c.com/*');
  const d = diffRegs([a, mk('b', 'https://b2.com/*'), c], [a, b, mk('x', 'https://x.com/*')]);
  assert.deepEqual(d.add.map((r) => r.id), ['c']);
  assert.deepEqual(d.update.map((u) => u.next.id), ['b']);
  assert.deepEqual(d.remove.map((r) => r.id), ['x']);
  const same = diffRegs([a], [{ ...a, allFrames: undefined as never, excludeMatches: undefined as never }]);
  assert.equal(same.update.length + same.add.length + same.remove.length, 0);
  // removed regs must be usable by callers (tabsFor reads excludeMatches)
  const gone = diffRegs([], [{ ...a, allFrames: undefined as never, excludeMatches: undefined as never }]);
  assert.deepEqual(gone.remove[0]!.excludeMatches, []);
});

test('buildState: a gated script has one js entry, require after the gate and in the body scope', () => {
  const code = `// ==UserScript==\n// @name N\n// @include /^https:\\/\\/a\\.com\\//\n// ==/UserScript==\n(() => { globalThis.out = Lib + 1; })();`;
  // no semicolon after the require and a body starting with `(`: must not become a call
  const { regs } = buildState([{ id: 's', code, enabled: true, requires: ['const Lib = (() => 41)()'] }]);
  assert.deepEqual(regs[0]!.matches, ['*://*/*']);
  assert.equal(regs[0]!.js!.length, 1);
  const js = regs[0]!.js![0]!.code;
  assert.ok(js.indexOf('location.href') < js.indexOf('const Lib') && js.indexOf('const Lib') < js.indexOf('Lib + 1'));
  const run = (href: string) => {
    const g: any = { location: { href } };
    new Function('globalThis', 'console', 'location', `return ${js}`)(g, { error() {} }, g.location);
    return g.out;
  };
  assert.equal(run('https://a.com/x'), 42);
  assert.equal(run('https://b.com/'), undefined);
});

test('buildState: an ungated script also runs its @require in the body scope, with signal and no page globals', () => {
  const code = `// ==UserScript==\n// @match https://a.com/*\n// @world main\n// ==/UserScript==\nglobalThis.out = [Lib, typeof signal];`;
  const { regs } = buildState([{ id: 's', code, enabled: true, requires: ['const Lib = signal.aborted ? 0 : 41'] }]);
  assert.equal(regs[0]!.js!.length, 1);
  const g: any = {};
  new Function('globalThis', 'console', `return ${regs[0]!.js![0]!.code}`)(g, { error() {} });
  assert.deepEqual(g.out, [41, 'object']);
  assert.equal('Lib' in g, false);
  const two = `// ==UserScript==\n// @match https://a.com/*\n// @require https://x/a.js\n// @require lib/b.js\n// ==/UserScript==\n`;
  assert.deepEqual(buildState([{ id: 't', code: two, enabled: true, requires: ['A', 'B'] }]).infos[0]!.files, [{ name: 'lib/b.js', code: 'B' }]);
  assert.equal(buildState([{ id: 'u', code, enabled: true, requires: ['A'] }]).infos[0]!.files, undefined);
});

test('buildState: a .css @require becomes a <style> with its text unchanged, before the body runs, gone on abort', () => {
  const css = '.a::before { content: "\\f101 `x` ${y}"; }\n.b { color: red }';
  const code = `// ==UserScript==\n// @match https://a.com/*\n// @require lib/s.css\n// ==/UserScript==\nglobalThis.out = added.length;`;
  const { regs, infos } = buildState([{ id: 's', code, enabled: true, requires: [css] }]);
  const added: { textContent: string; gone?: boolean }[] = [];
  const document = { head: { append: (s: any) => added.push(s) }, createElement: () => ({ gone: false, remove() { this.gone = true; } }) };
  const g: any = {};
  new Function('globalThis', 'console', 'document', 'added', `return ${regs[0]!.js![0]!.code}`)(g, { error() {} }, document, added);
  assert.equal(g.out, 1);
  assert.equal(added[0]!.textContent, css);
  g.__da.ac.s.abort(); // the script stops: its style goes too
  assert.equal(added[0]!.gone, true);
  assert.deepEqual(infos[0]!.files, [{ name: 'lib/s.css', code: css }]); // the manager shows the CSS itself
  const map = JSON.parse(decodeURIComponent(regs[0]!.js![0]!.code.split('charset=utf-8,')[1]!));
  assert.equal(map.sourcesContent[0].split('\n').length, 3); // one line per CSS line, and the closing line
});

test('buildState: @exclude regex alone keeps the registration, the gate excludes', () => {
  const code = `// ==UserScript==\n// @name N\n// @match https://a.com/*\n// @include https://a.com/z*\n// @exclude /private/\n// ==/UserScript==\nglobalThis.out = 1;`;
  const plain = buildState([{ id: 's', code: code.replace('// @include https://a.com/z*\n', ''), enabled: true, requires: ['var L = 1;'] }]).regs[0]!;
  assert.deepEqual(plain.matches, ['https://a.com/*']);
  assert.equal(plain.js!.length, 1);
  const reg = buildState([{ id: 's', code: code.replace('// @match https://a.com/*\n// @include https://a.com/z*', '// @match https://a.com/*'), enabled: true }]).regs[0]!;
  assert.deepEqual(reg.matches, ['https://a.com/*']);
  const run = (href: string) => {
    const g: any = { location: { href } };
    new Function('globalThis', 'console', 'location', `return ${reg.js![0]!.code}`)(g, { error() {} }, g.location);
    return g.out;
  };
  assert.equal(run('https://a.com/x'), 1);
  assert.equal(run('https://a.com/private'), undefined);
});

test('withSourceMap: each line of a part maps to its own file and line', async () => {
  const { withSourceMap } = await import('./registry.ts');
  const parts = [{ name: 'lib/a.js', code: 'a1\na2' }, { name: 's.user.js', code: 'm1\nm2\nm3' }];
  const code = `head\nmore head\n${parts.map((p) => p.code).join('\n;\n')}\ntail`;
  const out = withSourceMap('s', code, parts);
  const map = JSON.parse(decodeURIComponent(out.split('charset=utf-8,')[1]!));
  assert.deepEqual(map.sources, ['doanything://lib/a.js', 'doanything://s.user.js']);
  // decode: absolute [source, line] per generated line, '' where nothing maps
  const D = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const dec = (s: string) => { const r: number[] = []; let v = 0, sh = 0; for (const c of s) { const d = D.indexOf(c); v += (d & 31) << sh; if (d & 32) sh += 5; else { r.push(v & 1 ? -(v >> 1) : v >> 1); v = 0; sh = 0; } } return r; };
  let src = 0, ln = 0;
  const got = map.mappings.split(';').map((m: string) => { if (!m) return ''; const [, s, l] = dec(m); src += s!; ln += l!; return `${src}:${ln}`; });
  const lines = code.split('\n');
  assert.deepEqual(got.slice(0, lines.length), ['', '', '0:0', '0:1', '', '1:0', '1:1', '1:2', '']);
  assert.equal(withSourceMap('s', 'x', [parts[1]!]), 'x'); // one file: no map
});
