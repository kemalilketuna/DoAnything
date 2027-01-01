import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createFrameDecoder, encodeFrame, MAX_FRAME } from '../shared/framing.ts';
import * as store from './store.ts';
import { putScript, putVersions } from './fixtures.ts';
import * as endpoint from './endpoint.ts';

const code = (n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\n`;
const here = import.meta.dirname;
const ID = '0a1b2c3d';
type Msg = Record<string, any>;

let home: string;
let host: ChildProcess;
let inbox: Msg[] = [];
let waiters: (() => void)[] = [];
let exited: Promise<number | null>;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Waits return as soon as the message arrives; the cap only matters on a loaded machine, where starting the host or
// a `da` process can take seconds. Every test gets TEST_MS, so nothing can hang forever.
const SLOW_MS = 30_000;
const TEST_MS = 300_000;
async function next(pred: (m: Msg) => boolean = () => true, ms = SLOW_MS): Promise<Msg> {
  const end = Date.now() + ms;
  for (;;) {
    const i = inbox.findIndex(pred);
    if (i >= 0) return inbox.splice(i, 1)[0]!;
    if (Date.now() > end) throw new Error('timed out waiting for message');
    await new Promise<void>((r) => (waiters.push(r), setTimeout(r, 50)));
  }
}
const toHost = (m: unknown) => host.stdin!.write(encodeFrame(m));

let stdin: string | undefined; // what the next da gets on stdin (then closed)
function da(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(here, 'da.ts'), ...args], { env: process.env, timeout: SLOW_MS });
    if (stdin !== undefined) p.stdin.end(stdin);
    stdin = undefined;
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => resolve({ code: c, out, err }));
  });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = home;
  process.env.DOANYTHING_TIMEOUT_MS = '600';
  putScript('one', code());
  host = spawn(process.execPath, [path.join(here, 'host.ts')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  exited = new Promise((r) => host.on('exit', r));
  const dec = createFrameDecoder((m) => (inbox.push(m as Msg), waiters.splice(0).forEach((w) => w())));
  host.stdout!.on('data', (d) => dec.push(d));
  toHost({ op: 'hello', profile: { id: ID, label: 'me@a.com' } });
});
after(() => {
  if (host.exitCode === null && host.signalCode === null) host.kill();
  fs.rmSync(home, { recursive: true, force: true });
});

test('the host says ready, pushes nothing, and ignores a script change', { timeout: TEST_MS }, async () => {
  assert.deepEqual(await next(), { op: 'ready', import: true }); // the first profile here: it may take the scripts on disk
  putScript('two', code('y'));
  await wait(400);
  assert.equal(inbox.length, 0);
  fs.rmSync(path.join(store.scriptsDir(), 'two.user.js'));
});

test('import: ids, then one script with versions and lib files; the disk stays as it was', { timeout: TEST_MS }, async () => {
  putScript('lib-one', code('l').replace('// ==/UserScript==', '// @require lib/a.js\n// @require lib/gone.js\n// ==/UserScript=='));
  fs.writeFileSync(path.join(store.libDir(), 'a.js'), 'A');
  putScript('ver', code('v2'));
  putVersions('ver', { active: 2, list: [{ n: 1, at: '2026-01-01T00:00:00Z', code: code() }, { n: 2, at: '2026-01-02T00:00:00Z', note: 'note', by: 'me', code: code('v2') }] });
  const before = fs.readdirSync(store.scriptsDir(), { recursive: true }).sort();
  toHost({ id: 1, op: 'import' });
  assert.deepEqual((await next((m) => m.id === 1)).result, ['lib-one', 'one', 'ver']);
  toHost({ id: 2, op: 'import', scriptId: 'lib-one' });
  const l = (await next((m) => m.id === 2)).result;
  assert.deepEqual(l.files, { 'lib/a.js': 'A' });
  assert.match(l.warnings[0], /lib\/gone\.js left out/);
  toHost({ id: 3, op: 'import', scriptId: 'ver' });
  const o = (await next((m) => m.id === 3)).result;
  assert.deepEqual(o.versions.list.map((x: Msg) => [x.n, x.code === code(), x.note]), [[1, true, undefined], [2, false, 'note']]);
  assert.equal(o.versions.active, 2);
  toHost({ id: 4, op: 'import', scriptId: 'nope' });
  assert.deepEqual((await next((m) => m.id === 4)).result, { id: 'nope', skipped: 'no such script' });
  assert.deepEqual(fs.readdirSync(store.scriptsDir(), { recursive: true }).sort(), before);
});

test('the ops that wrote the disk are gone', { timeout: TEST_MS }, async () => {
  for (const [i, op] of ['resend', 'write', 'setEnabled', 'remove', 'useVersion', 'writeLib'].entries()) {
    toHost({ id: 10 + i, op, scriptId: 'one', code: code() });
    const r = await next((m) => m.id === 10 + i);
    assert.equal(r.ok, false);
    assert.match(r.error, /unknown op/);
  }
  assert.equal(fs.readFileSync(path.join(store.scriptsDir(), 'one.user.js'), 'utf8'), code());
});

test('da tabs and eval round trip', { timeout: TEST_MS }, async () => {
  const tabs = da('tabs');
  const req = await next((m) => m.op === 'tabs');
  toHost({ id: req.id, ok: true, result: [{ id: 5, url: 'https://a.com/', title: 'A' }] });
  const r = await tabs;
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), '5\thttps://a.com/\tA');

  const ev = da('eval', 'a.com', '1+1');
  const q = await next((m) => m.op === 'eval');
  assert.equal(q.tab, 'a.com');
  assert.equal(q.code, '1+1');
  toHost({ id: q.id, ok: true, result: 2 });
  assert.equal((await ev).out.trim(), '2');
  const evm = da('eval', 'a.com', 'window.x', '--main');
  const qm = await next((m) => m.op === 'eval' && m.main === true);
  assert.equal(qm.code, 'window.x');
  toHost({ id: qm.id, ok: true, result: 7 });
  assert.equal((await evm).out.trim(), '7');
});

test('da capture: events go to disk until stop; stop exits 1 when the browser cut it off; a start that fails leaves nothing', { timeout: TEST_MS }, async () => {
  const dir = path.join(home, 'cap');
  const event = (key: string, sequence: number, method: string, params = {}) => toHost({ op: 'captured', key, event: { sequence, observedAt: '', method, params } });
  const begin = async (to: string) => {
    const p = da('capture', 'start', '5', to);
    const q = await next((m) => m.op === 'capture' && m.action === 'start');
    assert.equal(q.dir, undefined);
    event(q.key, 1, 'Network.requestWillBeSent', { request: { headers: { Cookie: 'S3CR3T' } } });
    toHost({ id: q.id, ok: true, result: { tabId: 5, url: 'https://a.com/' } });
    const r = await p;
    assert.equal(r.code, 0, r.err);
    return q.key as string;
  };
  const key = await begin(dir);
  const live = await da('capture', 'status', '5');
  assert.deepEqual([JSON.parse(live.out).status, JSON.parse(live.out).events], ['recording', 1]);
  const stop = da('capture', 'stop', '5');
  const q = await next((m) => m.op === 'capture' && m.action === 'stop');
  await wait(1200); // longer than the time other requests get
  event(key, 2, 'capture.stopped');
  toHost({ id: q.id, ok: true, result: { tabId: 5 } });
  const r = await stop;
  assert.deepEqual([r.code, JSON.parse(r.out).status], [0, 'complete'], r.err);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /S3CR3T/);

  event(await begin(path.join(home, 'cap2')), 2, 'capture.stopped', { reason: 'the tab was closed' });
  const cut = await da('capture', 'stop', '5'); // the tab is gone: the host knows
  assert.deepEqual([cut.code, JSON.parse(cut.out).issues], [1, ['the tab was closed']]);

  const bad = da('capture', 'start', '6', path.join(home, 'cap3'));
  const b = await next((m) => m.op === 'capture' && m.action === 'start');
  toHost({ id: b.id, ok: false, error: 'no tab 6' });
  assert.match((await bad).err, /no tab 6/);
  assert.equal(fs.existsSync(path.join(home, 'cap3')), false);
  assert.equal((await next((m) => m.op === 'capture' && m.action === 'stop')).key, b.key); // nothing may go on sending
  assert.match((await da('capture', 'start', '5', dir)).err, /EEXIST/);
});

test('da open and close are forwarded', { timeout: TEST_MS }, async () => {
  const o = da('open', 'https://b.com/');
  const q = await next((m) => m.op === 'open');
  assert.equal(q.url, 'https://b.com/');
  toHost({ id: q.id, ok: true, result: { id: 9, url: 'https://b.com/', title: 'B' } });
  assert.equal((await o).out.trim(), '9\thttps://b.com/\tB');
  const c = da('close', '9');
  const q2 = await next((m) => m.op === 'close');
  assert.equal(q2.tab, 9);
  toHost({ id: q2.id, ok: true, result: null });
  assert.equal((await c).code, 0);
});

test('da watch/net/req/har/console forward and format', { timeout: TEST_MS }, async () => {
  const answer = async (op: string, result: unknown) => {
    const q = await next((m) => m.op === op);
    toHost({ id: q.id, ok: true, result });
    return q;
  };
  const w = da('watch', '5', '--reload');
  assert.deepEqual((({ op, tab, reload }) => ({ op, tab, reload }))(await answer('watch', { tabId: 5, watching: true })), { op: 'watch', tab: 5, reload: true });
  assert.equal((await w).code, 0);

  const n = da('net', 'a.com', '--all', '--grep', 'api', '--json');
  const q = await answer('net', '[{"n":1}]');
  assert.deepEqual([q.tab, q.all, q.grep, q.json], ['a.com', true, 'api', true]);
  assert.equal((await n).out.trim(), '[{"n":1}]');

  const r = da('req', '5', '3', '--raw');
  const rq = await answer('req', 'GET https://a.com/api');
  assert.deepEqual([rq.tab, rq.n, rq.raw], [5, 3, true]);
  assert.equal((await r).out.trim(), 'GET https://a.com/api');

  const file = path.join(home, 'out.har');
  const h = da('har', '5', file);
  await answer('har', { log: { entries: [{}, {}] } });
  assert.equal((await h).out.trim(), `${file}  2 entries`);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).log.entries.length, 2);

  const c = da('console', '5', '--clear');
  assert.equal((await answer('console', 'error  boom  (u:1)')).clear, true);
  assert.equal((await c).out.trim(), 'error  boom  (u:1)');

  const bad = await da('req', '5', 'x');
  assert.equal(bad.code, 1);

  const u = da('unwatch', '5');
  assert.equal((await answer('unwatch', { tabId: 5, watching: false })).tab, 5);
  assert.equal((await u).code, 0);
});

test('da inspection commands forward and print', { timeout: TEST_MS }, async () => {
  const answer = async (op: string, result: unknown) => {
    const q = await next((m) => m.op === op);
    toHost({ id: q.id, ok: true, result });
    return q;
  };
  const run = async (args: string[], op: string, result: unknown) => {
    const p = da(...args);
    const q = await answer(op, result);
    return { q, out: (await p).out.trim() };
  };
  let r = await run(['inspect', '5'], 'inspect', 'url: https://a.com/');
  assert.deepEqual([r.q.tab, r.out], [5, 'url: https://a.com/']);
  r = await run(['listeners', 'a.com', '#b', '--ancestors'], 'listeners', 'button  click');
  assert.deepEqual([r.q.tab, r.q.selector, r.q.ancestors], ['a.com', '#b', true]);
  r = await run(['ax', '5', 'main'], 'ax', 'button "Go"');
  assert.equal(r.q.selector, 'main');
  r = await run(['sources', '5'], 'sources', '1  https://a.com/x.js  10');
  r = await run(['source', '5', 'x.js', '--grep', 'foo', '--lines', '1:5'], 'source', '3: foo');
  assert.deepEqual([r.q.query, r.q.grep, r.q.lines], ['x.js', 'foo', '1:5']);
  r = await run(['coverage', 'stop', '5'], 'coverage', 'f u:1 2');
  assert.deepEqual([r.q.tab, r.q.action], [5, 'stop']);
  assert.equal((await da('coverage', 'pause', '5')).code, 1);
  r = await run(['record', 'start', '5', '--reload'], 'record', 'recording');
  assert.deepEqual([r.q.action, r.q.reload, r.out], ['start', true, 'recording']);
  r = await run(['record', 'stop', '5', '--raw'], 'record', 'recorded 1.0 s');
  assert.deepEqual([r.q.action, r.q.raw], ['stop', true]);
  assert.deepEqual((await Promise.all([['5'], ['pause', '5'], ['start'], ['start', '5', 'x']].map((x) => da('record', ...x)))).map((b) => b.code), [1, 1, 1, 1]);
  r = await run(['trace', 'start', '5', '--at', 'app.js:1:20', 'id, f(a, b)'], 'trace', 'trace started at u:1:26');
  assert.deepEqual([r.q.action, r.q.on, r.out], ['start', { at: 'app.js:1:20', exprs: ['id', 'f(a, b)'] }, 'trace started at u:1:26']);
  r = await run(['trace', 'start', '5', '--xhr', '/api/'], 'trace', 'trace started');
  assert.deepEqual(r.q.on, { xhr: '/api/' });
  r = await run(['trace', 'start', '5', '--event', 'click'], 'trace', 'trace started');
  assert.deepEqual(r.q.on, { event: 'click' });
  r = await run(['trace', 'stop', '5', '--raw'], 'trace', '#1  +1 ms');
  assert.deepEqual([r.q.action, r.q.raw], ['stop', true]);
  // refused before anything reaches the browser: a broken expression would silently never record
  const bad = await Promise.all([['start', '5'], ['start', '5', '--at', 'app.js:1:2'], ['start', '5', '--at', 'app.js', 'id'], ['start', '5', '--at', 'app.js:1:2', 'id +'], ['start', '5', '--xhr', 'a', '--event', 'b'], ['pause', '5']].map((x) => da('trace', ...x)));
  assert.deepEqual(bad.map((b) => b.code), [1, 1, 1, 1, 1, 1]);
});

test('da action commands forward and print', { timeout: TEST_MS }, async () => {
  const run = async (args: string[], op: string, result: unknown) => {
    const p = da(...args);
    const q = await next((m) => m.op === op);
    toHost({ id: q.id, ok: true, result });
    return { q, out: (await p).out.trim() };
  };
  let r = await run(['click', '5', '#b'], 'click', 'clicked #b at (1,2)');
  assert.deepEqual([r.q.tab, r.q.selector, r.out], [5, '#b', 'clicked #b at (1,2)']);
  r = await run(['type', 'a.com', 'input', 'hi there'], 'type', 'hi there');
  assert.deepEqual([r.q.tab, r.q.text, r.out], ['a.com', 'hi there', 'hi there']);
  r = await run(['key', '5', 'Enter'], 'key', 'pressed Enter');
  assert.equal(r.q.key, 'Enter');
  r = await run(['nav', '5', 'https://a.com/'], 'nav', { url: 'https://a.com/', title: 'A' });
  assert.deepEqual([r.q.url, r.out], ['https://a.com/', 'https://a.com/\tA']);
  r = await run(['wait', '5', '#x', '2000'], 'wait', { found: true, ms: 12 });
  assert.deepEqual([r.q.selector, r.q.ms, r.out], ['#x', 2000, 'found 12 ms']);
  r = await run(['wait', '5', '#x'], 'wait', { found: false, ms: 5000 });
  assert.equal(r.out, 'timeout 5000 ms');
  assert.equal((await da('click', '5')).code, 1);
  assert.equal((await da('wait', '5', '#x', 'abc')).code, 1);
});

test('extension error and request timeout', { timeout: TEST_MS }, async () => {
  const p = da('eval', '1', 'boom');
  const q = await next((m) => m.op === 'eval');
  toHost({ id: q.id, ok: false, error: 'nope' });
  const r = await p;
  assert.equal(r.code, 1);
  assert.match(r.err, /nope/);

  const t = await da('tabs'); // never answered
  assert.equal(t.code, 1);
  assert.match(t.err, /timeout/);
  await next((m) => m.op === 'tabs');
});

const sockAlive = (p: string) =>
  new Promise<boolean>((r) => {
    const s = net.connect(p);
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
  });

test('a socket line with no end is cut off at MAX_FRAME, the host keeps serving', { timeout: TEST_MS }, async () => {
  const s = net.connect(endpoint.sockPath('chrome', process.platform, ID));
  let got = '';
  s.setEncoding('utf8').on('data', (d) => (got += d));
  const closed = new Promise((r) => s.on('close', r));
  s.on('error', () => {}); // the host may reset the socket mid-write
  s.write('x'.repeat(MAX_FRAME + 1));
  await closed;
  assert.match(got, /line too long/);
  assert.ok(await sockAlive(endpoint.sockPath('chrome', process.platform, ID)));
});

test('da script commands are relayed to the extension with their lib files', { timeout: TEST_MS }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  const ask = async (args: string[], op: string, result: unknown) => {
    const r = da(...args);
    const q = await next((m) => m.op === op);
    toHost({ id: q.id, ok: true, result });
    return { q, r: await r };
  };
  try {
    const withLib = code('n').replace('// ==/UserScript==', '// @require lib/x/a.js\n// ==/UserScript==');
    fs.mkdirSync(path.join(d, 'lib', 'x'), { recursive: true });
    fs.writeFileSync(path.join(d, 'lib', 'x', 'a.js'), 'A');
    fs.writeFileSync(path.join(d, 's.user.js'), withLib);
    fs.writeFileSync(path.join(d, 'plain.js'), code('n'));
    const w = await ask(['write', 'k', path.join(d, 's.user.js')], 'write', null);
    assert.deepEqual([w.q.script, w.q.code, w.q.files], ['k', withLib, { 'lib/x/a.js': 'A' }]);
    assert.equal(w.r.code, 0);
    assert.equal((await ask(['write', 'k', path.join(d, 'plain.js')], 'write', null)).q.files, undefined);
    fs.rmSync(path.join(d, 'lib', 'x', 'a.js'));
    const miss = await da('write', 'k', path.join(d, 's.user.js'));
    assert.equal(miss.code, 1);
    assert.match(miss.err, /@require lib\/x\/a\.js: .*a\.js is not a file/);
    const ls = await ask(['ls'], 'ls', [{ id: 'k', enabled: false, name: 'n', description: '' }]);
    assert.equal(ls.r.out, 'k\tdisabled\tn\n');
    assert.equal((await ask(['cat', 'k'], 'cat', code('n'))).r.out, code('n'));
    for (const op of ['enable', 'disable', 'rm']) assert.equal((await ask([op, 'k'], op, null)).q.script, 'k');
    const rv = await ask(['review', 'k', 'safe', 'looks', 'fine'], 'review', null);
    assert.deepEqual([rv.q.verdict, rv.q.note], ['safe', 'looks fine']);
    const vl = await ask(['version', 'k'], 'version', { active: 2, list: [{ n: 1, at: '2026-01-01T00:00:00Z' }, { n: 2, at: '2026-01-02T00:00:00Z', by: 'me', note: 'x' }] });
    assert.equal(vl.r.out, '  1\t2026-01-01\n* 2\t2026-01-02\tme\tx\n');
    const vn = await ask(['version', 'k', 'new', path.join(d, 'plain.js'), 'a', 'note', '--by', 'me'], 'version', 3);
    assert.deepEqual(vn.q.new, { code: code('n'), note: 'a note', by: 'me' });
    assert.equal(vn.r.out, 'version 3\n');
    assert.equal((await ask(['version', 'k', 'use', '1'], 'version', null)).q.use, 1);
    fs.writeFileSync(path.join(d, 'big.js'), code('n') + '//' + 'x'.repeat(1_000_000));
    const big = await da('write', 'k', path.join(d, 'big.js'));
    assert.equal(big.code, 1);
    assert.match(big.err, /one message to the browser can carry/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('da sync is relayed to the extension: setup hands over the token, status and now print its reply', { timeout: TEST_MS }, async () => {
  const reply = (summary: unknown, more = {}) => ({ configured: true, space: 'default', ...more, status: { time: 0, summary: { pushed: 1, pulled: 2, conflicts: 0, errors: [] } }, summary, gated: [{ id: 'g', reasons: ['new script'] }], conflicts: ['c-conflict'] });
  const ask = async (args: string[], result: unknown) => {
    const r = da(...args);
    const q = await next((m) => m.op === 'sync');
    toHost({ id: q.id, ok: true, result });
    return { q, r: await r };
  };
  const now = await ask(['sync'], reply({ pushed: 1, pulled: 2, conflicts: 0, errors: [] }));
  assert.equal(now.q.action, undefined);
  assert.match(now.r.out, /pushed 1, pulled 2, conflicts 0, errors 0\n.*turned off[^]*g: new script/);
  const st = await ask(['sync', 'status'], reply(undefined));
  assert.equal(st.q.action, 'status');
  assert.match(st.r.out, /^space: default\nlast sync: 1970-01-01T00:00:00.000Z  pushed 1[^]*g: new script[^]*c-conflict/);
  assert.match((await ask(['sync'], reply(null))).r.out, /still syncing/);
  stdin = 'secret-token\n';
  const setup = await ask(['sync', 'setup', 'https://s.example/'], reply({ pushed: 0, pulled: 0, conflicts: 0, errors: [] }, { space: `profile-${ID}`, spaces: [{ name: 'default', scripts: 3 }] }));
  assert.deepEqual([setup.q.action, setup.q.url, setup.q.token, setup.q.space], ['setup', 'https://s.example', 'secret-token', undefined]);
  assert.match(setup.r.out, /^space: profile-0a1b2c3d\nother spaces [^]*--space <name>[^]*default  3 scripts\npushed 0/);
  stdin = 'secret-token\n';
  assert.equal((await ask(['sync', 'setup', 'https://s.example/', '--space', 'default'], reply(null))).q.space, 'default');
  const left = await ask(['sync', 'leave'], { configured: false, status: null, gated: [], conflicts: [] });
  assert.deepEqual([left.q.action, left.r.out], ['leave', 'this profile no longer syncs; its scripts stay\n']);
  assert.doesNotMatch(setup.r.out + setup.r.err, /secret-token/);
  const bad = await da('sync', 'setup', 'http://example.com');
  assert.match(bad.err, /https/);
});

test('da profiles and profile name: the label comes from the extension, and a new one shows at once', { timeout: TEST_MS }, async () => {
  assert.equal((await da('profiles')).out, `chrome\tme@a.com\t${ID}\n`);
  const r = da('profile', 'name', 'Work');
  const q = await next((m) => m.op === 'profile');
  assert.equal(q.name, 'Work');
  toHost({ op: 'hello', profile: { id: ID, label: 'Work' } });
  toHost({ id: q.id, ok: true, result: null });
  assert.equal((await r).code, 0);
  assert.equal((await da('profiles')).out, `chrome\tWork\t${ID}\n`);
  assert.match((await da('profile', 'name', 'a\tb')).err, /profile name/);
  assert.match((await da('profile')).err, /usage/);
});

test('stdin close removes socket and exits', { timeout: TEST_MS }, async () => {
  const sock = endpoint.sockPath('chrome', process.platform, ID);
  if (process.platform === 'win32') assert.ok(await sockAlive(sock));
  else assert.ok(fs.existsSync(sock));
  host.stdin!.end();
  assert.equal(await exited, 0);
  if (process.platform === 'win32') assert.ok(!(await sockAlive(sock)));
  else assert.ok(!fs.existsSync(sock));
  const r = await da('tabs');
  assert.match(r.err, /not connected to a browser: run "da doctor"/);
});

test('da net-diff compares two captures without a host', { timeout: TEST_MS }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  try {
    const e = (url: string, status: number) => ({ method: 'GET', url, status, type: 'Fetch' });
    fs.writeFileSync(path.join(d, 'a.json'), JSON.stringify([e('https://a.com/x?t=1', 200), e('https://a.com/gone', 200)]));
    fs.writeFileSync(path.join(d, 'b.json'), JSON.stringify([e('https://a.com/x?t=2', 500), e('https://a.com/new', 200)]));
    const r = await da('net-diff', path.join(d, 'a.json'), path.join(d, 'b.json'));
    assert.equal(r.code, 0);
    assert.match(r.out, /\+ GET https:\/\/a.com\/new/);
    assert.match(r.out, /- GET https:\/\/a.com\/gone/);
    assert.match(r.out, /~ GET https:\/\/a.com\/x\?t {2}200 Fetch -> 500 Fetch/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
