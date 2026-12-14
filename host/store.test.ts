import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { homeDir } from '../shared/home.ts';

const code = (n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\nconsole.log(1)\n`;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('write/list/read, dirs are 0700', () => {
  assert.deepEqual(store.list(), []);
  store.write('a-1', code());
  assert.deepEqual(store.list(), [{ id: 'a-1', code: code(), enabled: true }]);
  assert.equal(store.read('a-1').code, code());
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(homeDir()).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.scriptsDir()).mode & 0o777, 0o700);
  }
});

test('enable/disable renames and write keeps state', () => {
  store.write('a', code());
  store.setEnabled('a', false);
  assert.ok(fs.existsSync(path.join(store.scriptsDir(), 'a.user.js.disabled')));
  assert.equal(store.list()[0]!.enabled, false);
  store.write('a', code('y'));
  assert.deepEqual(store.list().map((s) => [s.enabled, s.code]), [[false, code('y')]]);
  store.setEnabled('a', true);
  assert.equal(store.read('a').enabled, true);
  assert.throws(() => store.setEnabled('nope', true), /no such script/);
});

test('rm removes either state; no temp files remain', () => {
  store.write('a', code());
  store.write('b', code());
  store.setEnabled('b', false);
  store.remove('a');
  store.remove('b');
  store.remove('b');
  assert.deepEqual(fs.readdirSync(store.scriptsDir()), []);
});

test('invalid id and header rejected, nothing lands', () => {
  for (const id of ['', '../x', 'A', '_x', 'a.b']) assert.throws(() => store.write(id, code()), /invalid script id/);
  assert.throws(() => store.write('a', 'console.log(1)'), /invalid script header/);
  assert.throws(() => store.write('a', '// ==UserScript==\n// @name n\n// ==/UserScript==\n'), /invalid script header/);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(fs.readdirSync(store.scriptsDir()), []);
});

test('write with startOff: a new script lands disabled, an existing one keeps its state', () => {
  store.write('n', code(), true);
  assert.deepEqual(store.list().map((s) => [s.id, s.enabled]), [['n', false]]);
  store.write('e', code());
  store.write('e', code('y'), true);
  assert.equal(store.read('e').enabled, true);
});

test('versions: opt-in, edits go to the active one, switching restores it, rm drops them', () => {
  store.write('a', code('v1'));
  assert.equal(store.versions('a'), null);
  assert.equal(store.list()[0]!.versions, undefined);
  assert.throws(() => store.newVersion('a', 'no header'), /invalid script header/);
  assert.equal(store.versions('a'), null); // a refused version leaves no record behind
  assert.equal(store.newVersion('a', code('v2'), 'hides shorts', 'Claude'), 2);
  assert.equal(store.read('a').code, code('v2'));
  assert.deepEqual(store.versions('a')!.list.map((v) => [v.n, v.note, v.by]), [[1, undefined, undefined], [2, 'hides shorts', 'Claude']]);
  store.write('a', code('v2 edited'));
  store.useVersion('a', 1);
  assert.equal(store.read('a').code, code('v1'));
  assert.equal(store.list()[0]!.versions!.active, 1);
  store.useVersion('a', 2);
  assert.equal(store.read('a').code, code('v2 edited'));
  assert.throws(() => store.useVersion('a', 9), /no version 9/);
  assert.throws(() => store.useVersion('b', 1), /no version 1/);
  fs.writeFileSync(path.join(store.scriptsDir(), '.versions', 'a.json'), '{');
  assert.equal(store.list()[0]!.versions, undefined);
  assert.throws(() => store.write('a', code('x')), /unreadable versions/);
  store.remove('a');
  assert.equal(store.versions('a'), null);
});

test('writeLib edits existing lib/ files only, never through a link out of the folder', () => {
  store.ensureDirs();
  const lib = store.libDir();
  fs.mkdirSync(path.join(lib, 'ui'));
  fs.writeFileSync(path.join(lib, 'ui', 'a.js'), 'old');
  store.writeLib('lib/ui/a.js', 'new');
  assert.equal(fs.readFileSync(path.join(lib, 'ui', 'a.js'), 'utf8'), 'new');
  assert.throws(() => store.writeLib('lib/ui/new.js', 'x'), /ENOENT/); // no new paths
  assert.throws(() => store.writeLib('lib/../x.js', 'x'), /not a lib\/ path/);
  assert.throws(() => store.writeLib('scripts/x.js', 'x'), /not a lib\/ path/);
  const out = path.join(home, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'b.js'), 'keep');
  fs.symlinkSync(out, path.join(lib, 'away'), process.platform === 'win32' ? 'junction' : undefined);
  assert.throws(() => store.writeLib('lib/away/b.js', 'x'), /outside the lib folder/);
  let linkedFile = false;
  try {
    fs.symlinkSync(path.join(out, 'b.js'), path.join(lib, 'b.js'));
    linkedFile = true;
  } catch (e: any) {
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
  }
  if (linkedFile) assert.throws(() => store.writeLib('lib/b.js', 'x'), /outside the lib folder/);
  assert.equal(fs.readFileSync(path.join(out, 'b.js'), 'utf8'), 'keep');
  assert.throws(() => store.writeLib('lib/ui/a.js', 'x'.repeat(store.MAX_FILE + 1)), /over/);
  assert.throws(() => store.writeLib('lib/ui', 'x'), /not a file/);
  assert.deepEqual(fs.readdirSync(path.join(lib, 'ui')), ['a.js']); // no temp files left
});

test('useVersion validates the id before touching the filesystem', () => {
  assert.throws(() => store.useVersion('../x', 1), /invalid script id/);
  assert.equal(fs.existsSync(home + '/h'), false);
});

test('code over MAX_FILE is refused by write and newVersion', () => {
  const big = code() + 'x'.repeat(store.MAX_FILE);
  assert.throws(() => store.write('a-1', big), /over/);
  store.write('a-1', code());
  assert.throws(() => store.newVersion('a-1', big), /over/);
  assert.equal(store.versions('a-1'), null);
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
