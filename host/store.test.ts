import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { homeDir } from '../shared/home.ts';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('libFile resolves existing lib/ files only, never through a link out of the folder', () => {
  store.ensureDirs();
  const lib = store.libDir();
  fs.mkdirSync(path.join(lib, 'ui'));
  fs.writeFileSync(path.join(lib, 'ui', 'a.js'), 'old');
  assert.equal(fs.readFileSync(store.libFile('lib/ui/a.js'), 'utf8'), 'old');
  assert.throws(() => store.libFile('lib/ui/new.js'), /ENOENT/);
  assert.throws(() => store.libFile('lib/../x.js'), /not a lib\/ path/);
  assert.throws(() => store.libFile('lib/ui'), /not a file/);
  const out = path.join(home, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'b.js'), 'keep');
  fs.symlinkSync(out, path.join(lib, 'away'), process.platform === 'win32' ? 'junction' : undefined);
  assert.throws(() => store.libFile('lib/away/b.js'), /outside the lib folder/);
});

test('hostKey: made once, 32 bytes, same on every read; a bad key file is no key', () => {
  fs.mkdirSync(homeDir(), { recursive: true });
  assert.equal(endpoint.hostKey(), undefined);
  const k = endpoint.hostKey(true)!;
  assert.equal(k.length, 32);
  assert.deepEqual(endpoint.hostKey(), k);
  assert.deepEqual(endpoint.hostKey(true), k);
  assert.deepEqual(fs.readdirSync(homeDir()).filter((f) => f.startsWith('host.key')), ['host.key']);
  fs.writeFileSync(path.join(homeDir(), 'host.key'), 'abcd');
  assert.equal(endpoint.hostKey(), undefined);
  assert.notEqual(endpoint.proof(k, 'n1'), endpoint.proof(k, 'n2'));
});
