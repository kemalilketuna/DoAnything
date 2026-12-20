import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { listeners } from './listeners.ts';
import { createGecko } from './session.ts';

// Packets recorded in rdp-notes.md (c): inspector -> walker -> querySelector -> domnode getEventListenerInfo.
const node = (n: number, nodeName: string, id?: string) => ({ actor: `dn${n}`, nodeName, attrs: id ? [{ name: 'id', value: id }] : [] });
const ev = (o: object) => ({ type: 'click', handler: 'function f() {}', origin: 'http://127.0.0.1:8801/:16:16', tags: '', capturing: false, hide: {}, enabled: true, ...o });
const info: Record<string, object[]> = {
  dn1: [ev({ handler: "function onPlain(e) {\n  console.log('plain clicked', e.isTrusted);\n}" })],
  dn2: [ev({ handler: 'function capFn() {}', origin: 'http://127.0.0.1:8801/:18:71', capturing: true }), ev({ handler: '() => {}', origin: 'http://127.0.0.1:8801/:18:90' })],
  dn3: [ev({ type: 'click', handler: 'function myJqHandler(e) {}', origin: 'http://127.0.0.1:8801/jq.html:5:20', tags: 'jQuery', hide: { capturing: true }, capturing: true, enabled: false }), ev({ handler: 'x'.repeat(400), origin: 'http://127.0.0.1:8801/jquery.js:2:37925' })],
  dn4: [], dn9: [ev({ origin: 'resource:///actors/SearchSERPTelemetryChild.sys.mjs:269:22' }), ev({ origin: 'chrome://browser/content/x.js:1:1' }), ev({ origin: 'http://a/p.js:1:1' })], doc: [ev({ type: 'load' })], dn5: [ev({ type: 'keydown', handler: 'function delegated(e) {}', origin: 'http://h/:9:9' })],
};
const bySel: Record<string, any> = { '#plain': node(1, 'BUTTON', 'plain'), '#cap': node(2, 'BUTTON', 'cap'), '#wrap': node(3, 'DIV', 'wrap'), '#none': node(4, 'P'), '#item': node(7, 'LI'),
  ':root>:nth-child(2)>:nth-child(1)': node(5, 'DIV', 'app'), ':root>:nth-child(2)': node(8, 'BODY'), ':root': node(6, 'HTML'), '#chrome': node(9, 'TEXTAREA', 'chrome') };

function setup() {
  const mk = (parent?: any): any => { const e: any = { parentElement: parent, children: [] }; parent?.children.push(e); return e; };
  const html = mk(), head = mk(html), body = mk(html), app = mk(body), item = mk(app);
  void head;
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 7, page: { setTimeout, document: { querySelector: (s: string) => (s === '#item' ? item : null) } } };
    const els = new Map<any, any[]>();
  const win: any = { document: { documentElement: {} }, browsingContext: { id: 7 } };
  els.set(win, [{ type: 'resize', capturing: false, src: 'function onResize() {}' }]);
  els.set(win.document, [{ type: 'click', capturing: true, src: 'function onDoc() {}' }]);
  els.set(win.document.documentElement, [{ type: 'keydown', capturing: false, src: 'function onHtml() {}' }, { type: 'load', capturing: false, src: 'function same() {}' }]);
  els.set(win.document, [...els.get(win.document)!, { type: 'load', capturing: false, src: 'function same() {}' }]);
  const content = { Function: { prototype: { toString() { return String(this); } } }, Services: { ww: { getWindowEnumerator: () => [win] }, els: { getListenerInfoFor: (x: any) => (els.get(x) ?? []).map((i) => ({ type: i.type, capturing: i.capturing, listenerObject: i.src })) } } };
  const f = fakeRdp([tab], {}, { content, other: (to, type, p) => {
    if (type === 'getWalker') return { from: to, walker: { actor: 'walker', root: { actor: 'doc', nodeName: '#document', attrs: [] } } };
    if (type === 'querySelector') return { from: to, node: bySel[p.selector] };
    if (type === 'getEventListenerInfo') return { from: to, events: info[to] ?? [] };
    if (type === 'releaseNode') return { from: to };
    return undefined;
  } });
  const orig = f.rdp.request;
  f.rdp.request = async (to, type, params) => type === 'getTarget' && to === 't1' ? { from: to, frame: { consoleActor: 'con:t1', processID: 7, browsingContextID: 7, inspectorActor: 'insp' } } : orig(to, type, params);
  const g = createGecko(async () => f.rdp);
  const tabOf = { tabId: 1, desc: 't1', bcid: 7, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };
  return { f, run: (sel: string, anc?: boolean) => g.withTab(tabOf, (s) => listeners(g, s, sel, anc)) };
}

test('listeners: Chrome line format; whitespace collapsed; origin is url:line:col', async () => {
  const { run } = setup();
  assert.equal(await run('#plain'), "button#plain  click  http://127.0.0.1:8801/:16:16  function onPlain(e) { console.log('plain clicked', e.isTrusted); }");
});

test('listeners: capture flag; framework tag shown, capture hidden by devtools not claimed; preview capped at 300', async () => {
  const { run } = setup();
  assert.equal((await run('#cap')).split('\n').map((l) => l.split('  ')[1] + '|' + l.split('  ')[2]).join(','), 'click [capture]|http://127.0.0.1:8801/:18:71,click|http://127.0.0.1:8801/:18:90');
  const jq = (await run('#wrap')).split('\n');
  assert.match(jq[0]!, /^div#wrap {2}click \[jQuery\] {2}http:\/\/127\.0\.0\.1:8801\/jq\.html:5:20 {2}function myJqHandler/);
  assert.equal(jq[1]!.split('  ')[3]!.length, 300);
});

test('listeners: none, no match; releases the nodes it made', async () => {
  const { run, f } = setup();
  assert.equal(await run('#none'), '(no listeners)');
  await assert.rejects(run('#nope'), /^Error: no element matches #nope$/);
  assert.deepEqual(f.calls.filter((c) => c[1] === 'releaseNode').map((c) => c[2].node), ['dn4']);
});

test('listeners --ancestors: the element, each ancestor by a numeric path (data, not code), then the document', async () => {
  const { run, f } = setup();
  assert.equal(await run('#item', true), [
    'div#app  keydown  http://h/:9:9  function delegated(e) {}',
    '#document  load  http://127.0.0.1:8801/:16:16  function f() {}',
  ].join('\n'));
  assert.deepEqual(f.calls.filter((c) => c[1] === 'querySelector').map((c) => c[2].selector), ['#item', ':root>:nth-child(2)>:nth-child(1)', ':root>:nth-child(2)', ':root']);
});

test('listeners: devtools merges window, document and html into the html node; each entry gets its real owner, once', async () => {
  const { run } = setup();
  const e = (type: string, handler: string, capturing = false) => ev({ type, handler, capturing, origin: 'http://h/:1:1' });
  info.dn6 = [e('resize', 'function onResize() {}'), e('keydown', 'function onHtml() {}'), e('click', 'function onDoc() {}', true), e('load', 'function same() {}'), e('load', 'function same() {}'), e('mystery', 'function () {}')];
  info.doc = [e('click', 'function onDoc() {}', true), e('load', 'function same() {}'), e('load', 'function docOnly() {}')];
  const out = (await run('#item', true)).split('\n').map((l) => l.split('  ').slice(0, 2).join(' '));
  assert.deepEqual(out, ['div#app keydown', 'window resize', 'html keydown', '#document click [capture]', '#document|html load', '#document|html load', 'window|#document|html mystery', '#document load']);
});

test('listeners: Firefox own chrome handlers are dropped, page ones kept', async () => {
  const { run } = setup();
  assert.equal(await run('#chrome'), 'textarea#chrome  click  http://a/p.js:1:1  function f() {}');
});
