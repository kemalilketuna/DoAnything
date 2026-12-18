import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createFrameDecoder, encodeFrame, MAX_FRAME } from '../shared/framing.ts';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';

const code = (n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\n`;
const here = import.meta.dirname;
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

function da(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(here, 'da.ts'), ...args], { env: process.env, timeout: SLOW_MS });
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
  store.write('one', code());
  host = spawn(process.execPath, [path.join(here, 'host.ts')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  exited = new Promise((r) => host.on('exit', r));
  const dec = createFrameDecoder((m) => (inbox.push(m as Msg), waiters.splice(0).forEach((w) => w())));
  host.stdout!.on('data', (d) => dec.push(d));
});
after(() => {
  if (host.exitCode === null && host.signalCode === null) host.kill();
  fs.rmSync(home, { recursive: true, force: true });
});

test('initial push, push on change, none when unchanged', { timeout: TEST_MS }, async () => {
  const m = await next();
  assert.equal(m.op, 'scripts');
  assert.deepEqual(m.scripts, [{ id: 'one', code: code(), enabled: true }]);
  store.write('one', code()); // same content: no push
  await wait(400);
  assert.equal(inbox.length, 0);
  store.write('two', code('y'));
  const m2 = await next();
  assert.deepEqual(m2.scripts.map((s: Msg) => s.id), ['one', 'two']);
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

test('durable recording persists native events and requires a matching terminal acknowledgement', { timeout: TEST_MS }, async () => {
  const output = path.join(home, 'capture');
  const start = da('record', '5', output);
  const tabs = await next((m) => m.op === 'tabs');
  toHost({ id: tabs.id, ok: true, result: [{ id: 5, url: 'https://a.com/' }] });
  const watch = await next((m) => m.op === 'watch' && typeof m.captureID === 'string');
  const captureID = watch.captureID;
  toHost({ id: 40_001, op: 'captureEvent', captureID, event: { sequence: 1, observedAt: new Date().toISOString(), method: 'capture.scope', params: { engine: 'fake-cdp' } } });
  assert.equal((await next((m) => m.id === 40_001)).ok, true);
  toHost({ id: watch.id, ok: true, result: { tabId: 5, watching: true } });
  assert.equal((await start).code, 0);
  const stop = da('record-stop', '5');
  const unwatch = await next((m) => m.op === 'unwatch' && m.finishCapture === true);
  assert.equal(unwatch.captureID, captureID);
  toHost({ id: 40_002, op: 'captureEvent', captureID, event: { sequence: 2, observedAt: new Date().toISOString(), method: 'capture.stopped', params: {} } });
  assert.equal((await next((m) => m.id === 40_002)).result.lastSequence, 2);
  toHost({ id: unwatch.id, ok: true, result: { tabId: 5, watching: false, capture: { captureID, lastSequence: 2 } } });
  const stopped = await stop;
  assert.equal(stopped.code, 0, stopped.err);
  assert.equal(JSON.parse(stopped.out).status, 'complete');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'), 'utf8')).events, 2);
  assert.equal(fs.readFileSync(path.join(output, 'events.jsonl'), 'utf8').trim().split('\n').length, 2);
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

test('extension write/setEnabled/remove/list requests', { timeout: TEST_MS }, async () => {
  toHost({ id: 1, op: 'write', scriptId: 'three', code: code('z') });
  assert.deepEqual(await next((m) => m.id === 1), { id: 1, ok: true, result: null });
  toHost({ id: 2, op: 'write', scriptId: 'bad', code: 'nope' });
  const bad = await next((m) => m.id === 2);
  assert.equal(bad.ok, false);
  toHost({ id: 3, op: 'setEnabled', scriptId: 'three', enabled: false });
  await next((m) => m.id === 3);
  assert.equal(store.read('three').enabled, false);
  toHost({ id: 4, op: 'resend' });
  assert.equal((await next((m) => m.op === 'scripts')).scripts.length, 3); // pushed again although nothing changed
  await next((m) => m.id === 4);
  toHost({ id: 5, op: 'remove', scriptId: 'three' });
  await next((m) => m.id === 5);
  assert.throws(() => store.read('three'));
});

const sockAlive = (p: string) =>
  new Promise<boolean>((r) => {
    const s = net.connect(p);
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
  });

test('a socket line with no end is cut off at MAX_FRAME, the host keeps serving', { timeout: TEST_MS }, async () => {
  const s = net.connect(endpoint.sockPath());
  let got = '';
  s.setEncoding('utf8').on('data', (d) => (got += d));
  const closed = new Promise((r) => s.on('close', r));
  s.on('error', () => {}); // the host may reset the socket mid-write
  s.write('x'.repeat(MAX_FRAME + 1));
  await closed;
  assert.match(got, /line too long/);
  assert.ok(await sockAlive(endpoint.sockPath()));
});

test('stdin close removes socket and exits', { timeout: TEST_MS }, async () => {
  const sock = endpoint.sockPath();
  if (process.platform === 'win32') assert.ok(await sockAlive(sock));
  else assert.ok(fs.existsSync(sock));
  host.stdin!.end();
  assert.equal(await exited, 0);
  if (process.platform === 'win32') assert.ok(!(await sockAlive(sock)));
  else assert.ok(!fs.existsSync(sock));
  const r = await da('tabs');
  assert.match(r.err, /not connected to a browser: run "da doctor"/);
});

test('da file ops work without a host', { timeout: TEST_MS }, async () => {
  process.env.DOANYTHING_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  try {
    const f = path.join(process.env.DOANYTHING_HOME, 'in.js');
    fs.writeFileSync(f, code('n'));
    assert.equal((await da('write', 'k', f)).code, 0);
    assert.equal((await da('ls')).out, 'k\tenabled\tn\n');
    assert.equal((await da('disable', 'k')).code, 0);
    assert.equal((await da('ls')).out, 'k\tdisabled\tn\n');
    assert.equal((await da('cat', 'k')).out, code('n'));
    assert.equal((await da('rm', 'k')).code, 0);
    const bad = await da('write', 'Bad', f);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /invalid script id/);
  } finally {
    fs.rmSync(process.env.DOANYTHING_HOME, { recursive: true, force: true });
  }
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
