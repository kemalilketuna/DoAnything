import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { EXTENSION_ID, HOST_NAME } from '../shared/constants.ts';
import { startHidden, type Deps } from './hidden.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-hidden-'));
process.env.DOANYTHING_HOME = home; // this file's own process
after(() => fs.rmSync(home, { recursive: true, force: true }));
const dir = path.join(home, 'chrome-hidden'), app = path.join(dir, 'Google Chrome.app');
const setup = (over: Partial<Deps> = {}) => {
  const out: string[] = [], opened: string[][] = [], copied: string[][] = [];
  const d: Deps = {
    platform: 'darwin', bin: () => '/Applications/Google Chrome.app', running: () => false, connected: async () => true,
    copyApp: (a, b) => void copied.push([a, b]), open: (a) => void opened.push(a), sleep: async () => {}, log: (m) => void out.push(m), ...over,
  };
  return { d, out, opened, copied };
};

test('first start: visible, on the extensions page, with a host of its own and the setup steps', async () => {
  const s = setup();
  await startHidden(s.d);
  assert.deepEqual(s.copied, [['/Applications/Google Chrome.app', app]]);
  assert.deepEqual(s.opened[0]!.slice(0, 5), ['-n', '-a', app, '--args', `--user-data-dir=${path.join(dir, 'profile')}`]);
  assert.equal(s.opened[0]!.at(-1), 'chrome://extensions');
  assert.match(s.out[0]!, /Load unpacked/);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'profile/NativeMessagingHosts', `${HOST_NAME}.json`), 'utf8'));
  assert.match(fs.readFileSync(m.path, 'utf8'), /DOANYTHING_HIDDEN=1/);
});

test('once DoAnything is in its profile: hidden, and it waits for the connection', async () => {
  fs.mkdirSync(path.join(dir, 'profile/Default/Local Extension Settings', EXTENSION_ID), { recursive: true });
  const s = setup();
  await startHidden(s.d);
  assert.deepEqual(s.opened[0]!.slice(0, 5), ['-n', '-g', '-j', '-a', app]);
  assert.equal(s.opened[0]!.at(-1), '--no-startup-window');
  assert.ok(!s.opened[0]!.some((a) => /headless|remote-debugging|user-agent/.test(a)));
  await assert.rejects(startHidden(setup({ connected: async () => false }).d), /did not connect within 20 s/);
});

test('already running: no second one; other systems: an error', async () => {
  const s = setup({ running: () => true });
  await startHidden(s.d);
  assert.deepEqual([s.opened, s.copied], [[], []]);
  await assert.rejects(startHidden(setup({ running: () => true, connected: async () => false }).d), /not connected: quit it/);
  await assert.rejects(startHidden(setup({ platform: 'linux' }).d), /macOS only/);
});
