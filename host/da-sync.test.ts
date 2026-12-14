import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as store from './store.ts';
import { checkUrl, lockedSync, readStatus } from './sync.ts';

const code = `// ==UserScript==\n// @name x\n// @match https://a.com/*\n// ==/UserScript==\n`;
let home: string;
let srv: http.Server;
let url: string;
let stored: object[];

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
  stored = [];
  srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer tok') return void res.writeHead(401).end('{}');
    if (req.method === 'GET') return void res.end(JSON.stringify({ scripts: stored }));
    const script = { id: req.url!.split('/').pop(), code, enabled: true, deleted: false, rev: 1, updated_at: 0 };
    stored.push(script);
    res.end(JSON.stringify({ script }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(srv.address() as any).port}`;
});
afterEach(() => {
  srv.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function da(stdin: string | null, ...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    // timeout: a stuck da is killed, so it can never hold the test file open.
    const p = spawn(process.execPath, [path.join(import.meta.dirname, 'da.ts'), ...args], { env: process.env, timeout: 60_000 });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => resolve({ code: c, out, err }));
    p.stdin.end(stdin ?? '');
  });
}

test('checkUrl: https or localhost http only', () => {
  assert.equal(checkUrl('https://x.workers.dev/'), 'https://x.workers.dev');
  assert.equal(checkUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => checkUrl('http://example.com'), /https/);
  assert.throws(() => checkUrl('nope'), /invalid/);
});

test('da sync setup reads token from stdin, writes 0600 config, syncs; status and sync work', async () => {
  store.write('one', code);
  let r = await da('tok\n', 'sync', 'setup', url);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pushed 1, pulled 0, conflicts 0, errors 0/);
  const cfg = path.join(process.env.DOANYTHING_HOME!, 'sync.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(cfg).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).token, 'tok');
  r = await da(null, 'sync');
  assert.match(r.out, /pushed 0/);
  store.write('one-conflict', code); // not yet pushed; status only lists it
  r = await da(null, 'sync', 'status');
  assert.match(r.out, /last sync: .*pushed 0/);
  assert.match(r.out, /one-conflict/);
  stored.push({ id: 'new1', code, enabled: true, deleted: false, rev: 1, updated_at: 0 });
  r = await da(null, 'sync');
  assert.match(r.out, /turned off[\s\S]*new1: new script/);
  assert.match((await da(null, 'sync', 'status')).out, /da enable <id>[\s\S]*new1/);
});

test('da sync errors: bad url, not configured, wrong token', async () => {
  assert.match((await da('tok', 'sync', 'setup', 'http://example.com')).err, /https/);
  assert.match((await da(null, 'sync')).err, /not configured/);
  assert.match((await da(null, 'sync', 'status')).out, /never synced/);
  const r = await da('wrong', 'sync', 'setup', url);
  assert.equal(r.code, 1);
  assert.match(r.err, /401/);
});

test('lock: a second concurrent sync is refused; a stale lock is taken over', async () => {
  await da('tok', 'sync', 'setup', url);
  const lock = path.join(process.env.DOANYTHING_HOME!, 'sync.lock');
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow = (async () => (await gate, new Response('{"scripts":[]}'))) as unknown as typeof fetch;
  const first = lockedSync(slow);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(lock));
  assert.equal(await lockedSync(slow), null);
  release();
  assert.ok(await first);
  assert.ok(!fs.existsSync(lock));
  assert.ok(readStatus()?.summary);
  fs.writeFileSync(lock, '999999999'); // dead pid
  assert.ok(await lockedSync(async () => new Response('{"scripts":[]}')));
});

test('a hung request times out into errors and releases the lock', async () => {
  await da('tok', 'sync', 'setup', url);
  process.env.DOANYTHING_SYNC_TIMEOUT_MS = '100'; // test-only override
  try {
    const hung = ((_u: string, init: RequestInit) =>
      new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const s = await lockedSync(hung);
    assert.equal(s!.errors.length, 1);
    assert.ok(!fs.existsSync(path.join(process.env.DOANYTHING_HOME!, 'sync.lock')));
  } finally {
    delete process.env.DOANYTHING_SYNC_TIMEOUT_MS;
  }
});
