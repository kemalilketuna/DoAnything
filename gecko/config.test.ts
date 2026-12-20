import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configPath, portFor, readConfig, sockPath, targetFor, writeConfig } from './config.ts';

test('config round trip, mode 0600, default ports', () => {
  process.env.DOANYTHING_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'da-cfg-'));
  assert.deepEqual(readConfig(), {});
  assert.equal(portFor('zen'), 9333);
  assert.equal(portFor('firefox'), 9334);
  writeConfig({ zen: { bin: '/z', profileRoot: '/r', port: 9400 } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(configPath()).mode & 0o777, 0o600);
  assert.equal(readConfig().zen?.bin, '/z');
  assert.equal(portFor('zen'), 9400);
  assert.equal(portFor('firefox'), 9334);
});

test('the DevTools server of an app: a socket in the data dir, or a TCP port on Windows', () => {
  process.env.DOANYTHING_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'da-cfg-'));
  assert.equal(sockPath('zen'), path.join(process.env.DOANYTHING_HOME, 'gecko-zen.sock'));
  assert.equal(targetFor('zen', {}, 'darwin'), sockPath('zen'));
  assert.equal(targetFor('firefox', {}, 'linux'), sockPath('firefox'));
  assert.equal(targetFor('zen', {}, 'win32'), 9333);
  assert.equal(targetFor('zen', { zen: { bin: '', profileRoot: '', port: 9400 } }, 'win32'), 9400);
  process.env.DOANYTHING_HOME = path.join(os.tmpdir(), 'x'.repeat(100));
  assert.throws(() => sockPath('zen'), /longer than 100 bytes; point DOANYTHING_HOME at a shorter folder/);
});
