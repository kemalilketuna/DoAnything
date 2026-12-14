import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configPath, portFor, readConfig, writeConfig } from './config.ts';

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
