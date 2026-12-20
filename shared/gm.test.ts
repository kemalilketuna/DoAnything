import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { connectVia, gmRuntime, isLocalHost } from './gm.ts';
import { VALUE_GRANTS } from './userscript.ts';
import { buildState } from './registry.ts';

const hdr = (...l: string[]) => ['// ==UserScript==', '// @name G', '// @match https://a.com/*', ...l, '// ==/UserScript=='].join('\n');

// Runs a registration's code in a fake page whose chrome.runtime answers like background.ts would.
async function run(code: string, answer: (m: any) => unknown, connect?: (o: any) => unknown) {
  const sent: any[] = [];
  const ctx: any = {
    console, setTimeout, URL, TextDecoder, Uint8Array, ArrayBuffer, Blob, URLSearchParams, atob, btoa, AbortController, JSON, Object, Promise, Error, String, Number,
    location: { href: 'https://a.com/p' },
    window: {},
    chrome: { runtime: { sendMessage: async (m: any) => (sent.push(m), { result: await answer(m) }), connect } },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const js of code) vm.runInContext(js, ctx);
  await new Promise((r) => setTimeout(r, 10));
  return { ctx, sent };
}

test('GM runtime: values preload, set, xhr, and only granted names exist', async () => {
  const body = `globalThis.out = { v: GM_getValue('k', 'dflt'), missing: GM_getValue('nope', 7), download: typeof GM_download, info: GM_info.script.name };
GM_setValue('n', { a: 1 });
GM_xmlhttpRequest({ url: '/api', responseType: 'json', onload: (r) => (globalThis.out.xhr = r.response) });`;
  const { regs } = buildState([{ id: 's', code: hdr('// @grant GM_getValue', '// @grant GM_setValue', '// @grant GM_xmlhttpRequest') + '\n' + body, enabled: true }], () => 'tok');
  const r = regs[0]!;
  assert.equal(r.worldId, 's');
  const { ctx, sent } = await run(r.js.map((j) => j.code) as never, (m) =>
    m.op === 'values' ? { k: 'stored' } : m.op === 'xhr' ? { status: 200, statusText: 'OK', finalUrl: m.req.url, headers: '', mime: 'application/json', b64: btoa('{"ok":true}') } : null,
  );
  assert.equal(ctx.__da.errors.s, undefined);
  assert.deepEqual({ ...ctx.out, xhr: { ...ctx.out.xhr } }, { v: 'stored', missing: 7, download: 'undefined', info: 'G', xhr: { ok: true } });
  assert.ok(sent.every((m) => m.id === 's' && m.token === 'tok'));
  assert.deepEqual({ ...JSON.parse(JSON.stringify(sent.find((m) => m.op === 'set'))), src: 0 }, { id: 's', token: 'tok', op: 'set', key: 'n', value: { a: 1 }, src: 0 });
  assert.equal(sent.find((m) => m.op === 'xhr').req.url, 'https://a.com/api');
});

test('GM_xmlhttpRequest: abort tells the background, fires onabort+onloadend once, never onload', async () => {
  const body = `globalThis.ev = [];
const h = GM_xmlhttpRequest({ url: '/slow', onload: () => ev.push('load'), onerror: () => ev.push('error'), onabort: () => ev.push('abort'), onloadend: () => ev.push('end') });
setTimeout(() => { h.abort(); h.abort(); }, 3);
const p = GM.xmlHttpRequest({ url: '/slow2' }); p.catch(() => ev.push('rejected')); setTimeout(() => p.abort(), 3);`;
  const { regs } = buildState([{ id: 's', code: hdr('// @grant GM_xmlhttpRequest', '// @grant GM.xmlHttpRequest') + '\n' + body, enabled: true }], () => 'tok');
  const { ctx, sent } = await run(regs[0]!.js.map((j) => j.code) as never, (m) => (m.op === 'xhr' ? new Promise(() => {}) : null)); // a request that never answers
  for (let i = 0; i < 2000 && ctx.ev.length < 3; i++) await new Promise((r) => setTimeout(r, 5)); // the script's 3 ms timers, late on a loaded machine
  assert.deepEqual([...ctx.ev].sort(), ['abort', 'end', 'rejected']);
  const aborts = sent.filter((m) => m.op === 'xhrAbort');
  assert.equal(aborts.length, 2); // one per request, the double abort() sent once
  assert.deepEqual(aborts.map((a) => a.rid), sent.filter((m) => m.op === 'xhr').map((x) => x.rid));
});

test('GM runtime: @grant none runs in the page with no token and no messaging', async () => {
  const { regs } = buildState([{ id: 'p', code: hdr('// @grant none') + '\nglobalThis.out = [typeof GM_setValue, unsafeWindow === window];', enabled: true }], () => 'tok');
  assert.equal(regs[0]!.world, 'MAIN');
  assert.equal(regs[0]!.worldId, undefined);
  assert.ok(!regs[0]!.js.at(-1)!.code.includes('"tok"'));
  const { ctx, sent } = await run(regs[0]!.js.map((j) => j.code) as never, () => null);
  assert.deepEqual([...ctx.out], ['undefined', true]);
  assert.equal(sent.length, 0);
});

test('unsafeWindow in its own world: says page variables are not visible, window methods keep working', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const body = `globalThis.out = [unsafeWindow.ytplayer, unsafeWindow.ytplayer, unsafeWindow.doc, unsafeWindow.self(), typeof unsafeWindow.Ctor.make];
unsafeWindow.fetch = () => 0;`;
  const code = hdr('// @grant unsafeWindow', '// @grant GM_setValue') + '\n' + body;
  const { regs } = buildState([{ id: 'u', code, enabled: true }], () => 'tok');
  assert.equal(regs[0]!.world, 'USER_SCRIPT');
  const js = regs[0]!.js.map((j) => j.code).join('\n');
  // a fake window: a method that needs `this`, and a constructor with a static
  const prelude = `window.doc = 1; window.self = ({ self() { return this === window; } }).self; window.Ctor = class { static make() {} };`;
  const { ctx } = await run([prelude, js] as never, (m) => (m.op === 'values' ? {} : null));
  assert.equal(ctx.__da.errors.u, undefined);
  assert.deepEqual([...ctx.out].slice(0, 4), [undefined, undefined, 1, true]); // a method like native ones runs on the real window
  assert.equal(ctx.out[4], 'function'); // constructors are not bound, so statics stay
  const said = warn.mock.calls.map((c) => String(c.arguments[2]));
  assert.deepEqual(said.map((s) => s.split(':')[0]), ['unsafeWindow.ytplayer', 'unsafeWindow.fetch']); // once per name
});

test('requires run first, in order', async () => {
  const { regs } = buildState([{ id: 'r', code: hdr('// @grant none') + '\nglobalThis.out = globalThis.lib;', enabled: true, requires: ['globalThis.lib = 1', 'globalThis.lib += 1'] }]);
  const { ctx } = await run(regs[0]!.js.map((j) => j.code) as never, () => null);
  assert.equal(ctx.out, 2);
});

test('a download error keeps the script unregistered and shows the error', () => {
  const { regs, infos } = buildState([{ id: 'e', code: hdr('// @require https://x/y.js'), enabled: true, error: 'could not fetch https://x/y.js' }]);
  assert.equal(regs.length, 0);
  assert.equal(infos[0]!.error, 'could not fetch https://x/y.js');
  assert.equal(infos[0]!.name, 'G');
});

const connectAllows = (connects: string[], host: string, pageHost: string) => connectVia(connects, host, pageHost) !== null;

test('connectAllows ports', () => {
  assert.ok(connectAllows([], 'localhost:3000', 'localhost:3000'));
  assert.ok(!connectAllows([], 'localhost:22', 'localhost:3000'));
  assert.ok(!connectAllows(['self'], 'localhost:22', 'localhost:3000'));
  assert.ok(connectAllows(['localhost'], 'localhost:22', 'localhost:3000'));
  assert.ok(connectAllows(['b.com'], 'api.b.com:8443', 'a.com'));
  assert.ok(!connectAllows(['*'], 'localhost:22', 'a.com'));
});

test('connectAllows', () => {
  assert.ok(connectAllows([], 'a.com', 'a.com'));
  assert.ok(!connectAllows([], 'b.com', 'a.com'));
  assert.ok(connectAllows(['b.com'], 'api.b.com', 'a.com'));
  assert.ok(!connectAllows(['b.com'], 'evilb.com', 'a.com'));
  assert.ok(connectAllows(['*'], 'x.y', 'a.com'));
  for (const u of ['http://localhost./', 'http://127.1/', 'http://2130706433/', 'http://192.168.1.5/', 'http://10.0.0.1/', 'http://[::1]/', 'http://[::127.0.0.1]/', 'http://[::ffff:10.0.0.1]/', 'http://[64:ff9b::a00:1]/', 'http://[fe80::1]/', 'http://printer.local/'])
    assert.ok(!connectAllows(['*'], new URL(u).hostname, 'a.com'), u);
  assert.ok(connectAllows(['*', 'localhost'], 'localhost', 'a.com'));
  assert.ok(connectAllows(['*'], 'fcdn.example.org', 'a.com')); // a name, not an IPv6 range
  for (const h of ['router', 'nas.lan', 'printer.home.arpa', 'x.corp', 'x.intranet', 'x.home', 'x.localdomain', 'x.box', 'x.private', 'x.test', 'x.example', 'x.invalid', 'x.localnet', 'localhost.', 'router.'])
    assert.ok(!connectAllows(['*'], h, 'a.com'), h);
  for (const h of ['x.y', 'fcdn.example.org', 'api.github.com', '8.8.8.8', '2001:4860:4860::8888']) assert.ok(connectAllows(['*'], h, 'a.com'), h);
  assert.ok(connectAllows(['router'], 'router', 'a.com'));
});

// A fake port: the test plays the background by calling push() / drop().
function fakePorts() {
  const ports: any[] = [];
  const connect = (o: any) => {
    const p: any = { name: o.name, msg: [] as any[], dis: [] as any[], onMessage: { addListener: (f: any) => p.msg.push(f) }, onDisconnect: { addListener: (f: any) => p.dis.push(f) }, disconnect() {} };
    ports.push(p);
    return p;
  };
  return { ports, connect };
}

test('value change listeners: local set is remote=false, another tab arrives on the port, a restart re-reads', async () => {
  const body = `globalThis.log = [];
globalThis.id = GM_addValueChangeListener('k', (n, o, v, r) => log.push([n, o, v, r]));
GM_setValue('k', 1);`;
  const { regs } = buildState([{ id: 's', code: hdr('// @grant GM_setValue', '// @grant GM_getValue', '// @grant GM_addValueChangeListener') + '\n' + body, enabled: true }], () => 'tok');
  let stored: Record<string, unknown> = {};
  const { ports, connect } = fakePorts();
  const { ctx } = await run(regs[0]!.js.map((j) => j.code) as never, (m) => (m.op === 'set' ? void (stored[m.key] = m.value) : m.op === 'values' ? stored : null), connect); // the real background stores a set; the old mock aliased the runtime's map
  const log = () => JSON.parse(JSON.stringify(ctx.log));
  assert.deepEqual(log(), [['k', null, 1, false]]);
  assert.deepEqual(JSON.parse(ports[0].name), { id: 's', token: 'tok' });
  const own = (m: any) => ports[0].msg.forEach((f: any) => f(m));
  own({ key: 'k', value: 2, src: 'someone else' });
  assert.deepEqual(log().at(-1), ['k', 1, 2, true]);
  const n = log().length;
  own({ key: 'k', value: 9, src: 'x' });
  own({ key: 'other', value: 1, src: 'x' });
  assert.equal(log().length, n + 1, 'other keys do not fire');
  // Worker restart: the port drops; the script reconnects and sees what changed meanwhile.
  stored = { k: 5 };
  ports[0].dis.forEach((f: any) => f());
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(ports.length, 2);
  assert.deepEqual(log().at(-1), ['k', 9, 5, true]);
});

test('no port without a value grant', async () => {
  const { regs } = buildState([{ id: 'n', code: hdr('// @grant GM_notification') + '\nglobalThis.out = 1;', enabled: true }], () => 'tok');
  const f = fakePorts();
  await run(regs[0]!.js.map((j) => j.code) as never, () => null, f.connect);
  assert.equal(f.ports.length, 0);
});

test('connectVia: direct for own site and named hosts, host only through *', () => {
  assert.equal(connectVia([], 'a.com', 'a.com'), 'direct');
  assert.equal(connectVia(['*'], 'a.com', 'a.com'), 'direct');
  assert.equal(connectVia(['b.com'], 'api.b.com', 'a.com'), 'direct');
  assert.equal(connectVia(['*', 'b.com'], 'api.b.com', 'a.com'), 'direct');
  assert.equal(connectVia(['*', 'localhost'], 'localhost:22', 'a.com'), 'direct');
  assert.equal(connectVia(['*'], 'x.y:8443', 'a.com'), 'host');
  assert.equal(connectVia(['*'], '8.8.8.8', 'a.com'), 'host');
  assert.equal(connectVia(['*'], 'localhost', 'a.com'), null);
  assert.equal(connectVia(['*'], '192.168.1.1', 'a.com'), null);
  assert.equal(connectVia(['*'], 'router', 'a.com'), null);
  assert.equal(connectVia(['b.com'], 'c.com', 'a.com'), null);
  assert.equal(connectVia(['self'], 'c.com', 'a.com'), null);
});

test('isLocalHost: reserved ranges are local, public controls are not', () => {
  for (const h of ['192.0.0.5', '198.18.0.1', '198.19.255.1', '192.0.2.7', '198.51.100.7', '203.0.113.7', '192.88.99.1', '224.0.0.1', '239.1.1.1', '240.0.0.1', '255.255.255.255', 'fec0::1', 'feff::1', 'ff02::1', '2002:808:808::1', '2001:0:4136:e378::1', '2001::1', '2001:db8::1'])
    assert.equal(isLocalHost(h), true, h);
  for (const h of ['8.8.8.8', '1.1.1.1', '223.5.5.5', '198.20.0.1', '192.0.3.1', '2001:4860:4860::8888', '2606:4700:4700::1111', '2001:1::1'])
    assert.equal(isLocalHost(h), false, h);
});

test('GM runtime: values and resources are prototype-free maps', async () => {
  const body = `GM_setValue('__proto__', 5);
globalThis.out = [GM_getValue('toString', 'd'), GM_getValue('__proto__'), GM_listValues().join(), GM_getResourceURL('constructor'), GM_getResourceText('toString'), GM_getResourceText('r')];`;
  const { regs } = buildState([{ id: 'q', code: hdr('// @grant GM_getValue', '// @grant GM_setValue', '// @grant GM_listValues', '// @grant GM_getResourceURL', '// @grant GM_getResourceText') + '\n' + body, enabled: true, resources: { r: { mime: 'text/plain', b64: btoa('hi') } } }], () => 't');
  const { ctx } = await run(regs[0]!.js.map((j) => j.code) as never, (m) => (m.op === 'values' ? JSON.parse('{"__proto__":1}') : null));
  assert.equal(ctx.__da.errors.q, undefined);
  assert.deepEqual([...ctx.out], ['d', 5, '__proto__', null, null, 'hi']);
});

test('gmRuntime loads values for every value grant', () => {
  const hasValues = /const hasValues = has\(([^)]*)\)/.exec(String(gmRuntime))?.[1];
  assert.deepEqual(hasValues?.split(',').map((g) => g.trim().slice(1, -1)), VALUE_GRANTS);
});
