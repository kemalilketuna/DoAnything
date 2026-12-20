import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.ts';
import { putScript, putVersions } from './fixtures.ts';
import { importIds, importScript, importSyncConfig } from './import.ts';
import { MAX_NATIVE_MESSAGE } from './assets.ts';

const code = (extra = '') => `// ==UserScript==\n// @name x\n// @match https://a.com/*\n${extra}// ==/UserScript==\n`;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
  store.ensureDirs();
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('a lib symlink out of the folder is left out with a warning, the script still comes', () => {
  fs.writeFileSync(path.join(home, 'secret'), 'S');
  fs.writeFileSync(path.join(store.libDir(), 'ok.js'), 'OK');
  let linked = true;
  try {
    fs.symlinkSync(path.join(home, 'secret'), path.join(store.libDir(), 'link.js'));
  } catch {
    linked = false; // Windows without the privilege
  }
  putScript('s', code('// @require lib/ok.js\n// @require lib/link.js\n'));
  assert.deepEqual(importIds(), ['s']);
  const r = importScript('s') as any;
  assert.deepEqual(r.files, { 'lib/ok.js': 'OK' });
  if (linked) assert.match(r.warnings.join(), /lib\/link\.js left out: it is outside the lib folder/);
});

test('a script over the native message cap is skipped with its size, others are unaffected', () => {
  putScript('a', code());
  putScript('big', code('// @version 2\n'));
  putVersions('big', { active: 2, list: [{ n: 1, at: 'x', code: code() }, { n: 2, at: 'x', code: code('// @version 2\n') }] });
  fs.writeFileSync(path.join(store.libDir(), 'f.js'), 'x'.repeat(store.MAX_FILE));
  fs.writeFileSync(path.join(store.libDir(), 'g.js'), 'x'.repeat(store.MAX_FILE));
  putScript('huge', code('// @require lib/f.js\n// @require lib/g.js\n'));
  assert.ok(store.MAX_FILE * 2 > MAX_NATIVE_MESSAGE);
  assert.match((importScript('huge') as any).skipped, /KB; the limit is 900 KB/);
  assert.equal((importScript('a') as any).skipped, undefined);
  assert.equal((importScript('big') as any).versions.list.length, 2);
  assert.deepEqual(importScript('nope'), { id: 'nope', skipped: 'no such script' });
});

test('importSyncConfig: sync.json and sync-state.json as they are, null without sync.json, nothing changed on disk', () => {
  assert.equal(importSyncConfig(), null);
  const dir = process.env.DOANYTHING_HOME!;
  fs.writeFileSync(path.join(dir, 'sync.json'), JSON.stringify({ url: 'https://s.example', token: 't' }));
  assert.deepEqual(importSyncConfig(), { url: 'https://s.example', token: 't', state: {} });
  fs.writeFileSync(path.join(dir, 'sync-state.json'), JSON.stringify({ a: { rev: 1, hash: 'h' } }));
  assert.deepEqual(importSyncConfig()!.state, { a: { rev: 1, hash: 'h' } });
  fs.writeFileSync(path.join(dir, 'sync.json'), '{"url":1}');
  assert.equal(importSyncConfig(), null);
  assert.ok(fs.existsSync(path.join(dir, 'sync.json')) && fs.existsSync(path.join(dir, 'sync-state.json')));
});
