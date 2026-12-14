import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPrivateHome, writePrivate } from './home.ts';

test('assertPrivateHome: on Windows the data dir must be inside the user profile', () => {
  const at = (dir: string) => () => assertPrivateHome(dir, 'win32', 'C:\\Users\\Ann', (p) => p);
  assert.doesNotThrow(at('C:\\Users\\Ann\\.doanything'));
  assert.doesNotThrow(at('c:\\users\\ann\\AppData\\Local\\Temp\\da-1'));
  assert.throws(at('D:\\shared\\.doanything'), /outside your user profile/);
  assert.throws(at('C:\\Users\\Anna\\.doanything'), /outside your user profile/);
  assert.doesNotThrow(() => assertPrivateHome('/tmp/x', 'darwin', '/Users/ann', (p) => p));
});

test('writePrivate: writes 0600, leaves no temp file, and removes it when the rename fails', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-wp-'));
  const prev = process.env.DOANYTHING_HOME;
  process.env.DOANYTHING_HOME = home;
  try {
    const f = path.join(home, 'a.json');
    writePrivate(f, 'x');
    assert.equal(fs.readFileSync(f, 'utf8'), 'x');
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    const dir = path.join(home, 'adir');
    fs.mkdirSync(dir);
    assert.throws(() => writePrivate(dir, 'y')); // renaming a file over a directory fails
    assert.deepEqual(fs.readdirSync(home).sort(), ['a.json', 'adir']);
  } finally {
    if (prev === undefined) delete process.env.DOANYTHING_HOME;
    else process.env.DOANYTHING_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
