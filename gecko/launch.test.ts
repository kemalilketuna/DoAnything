import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseWinPids, start, type Deps } from './launch.ts';
import type { Found } from './apps.ts';

const f = (app: string, name: string): Found => ({ app: app as any, name, bin: `/x/${app}`, profileRoot: '/r', port: 9333 });
const setup = (over: Partial<Deps> = {}, apps = [f('zen', 'Zen')]) => {
  process.env.DOANYTHING_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dals-'));
  const out: string[] = [], spawned: string[][] = [], installs: any[] = [];
  let up = false;
  const d: Deps = {
    installed: () => apps, pids: () => [], busy: async () => false, listeners: () => `p1\nczen\nu${process.getuid?.() ?? 0}\nn127.0.0.1:9333\n`, remote: async () => up,
    spawn: (bin, args) => { spawned.push([bin, ...args]); up = true; return 1; },
    install: async (port, app, xpi) => { installs.push([port, app, xpi]); return 'id@x'; },
    run: (c, a) => { out.push(`run ${c} ${a.join(' ')}`); }, sleep: async () => {}, isTTY: false, log: (m) => out.push(m), ...over,
  };
  return { d, out, spawned, installs, cfg: () => JSON.parse(fs.readFileSync(path.join(process.env.DOANYTHING_HOME!, 'gecko.json'), 'utf8')) };
};

test('not running: spawns with the port, saves it', async () => {
  const s = setup();
  await start({}, s.d);
  assert.deepEqual(s.spawned, [['/x/zen', '--remote-debugging-port', '9333']]);
  assert.equal(s.cfg().zen.port, 9333);
});

test('port busy: next free, or error after +10', async () => {
  const s = setup({ busy: async (p) => p < 9335 });
  await start({}, s.d);
  assert.equal(s.spawned[0]![2], '9335');
  assert.equal(s.cfg().zen.port, 9335);
  const s2 = setup({ busy: async () => true });
  await assert.rejects(start({}, s2.d), /no free port/);
});

test('app choice: several without a saved one lists them; argument wins; unknown fails', async () => {
  const s = setup({}, [f('zen', 'Zen'), f('firefox', 'Firefox')]);
  await assert.rejects(start({}, s.d), /zen\|firefox/);
  await start({ app: 'firefox' }, s.d);
  assert.equal(s.spawned[0]![0], '/x/firefox');
  await assert.rejects(start({ app: 'nope' }, s.d), /unknown app/);
});

test('running with remote on / without / --restart', async () => {
  const on = setup({ pids: () => [5], remote: async () => true });
  await start({}, on.d);
  assert.match(on.out[0]!, /already running with remote control on port 9333/);
  assert.equal(on.spawned.length, 0);

  const off = setup({ pids: () => [5] });
  await assert.rejects(start({}, off.d), { message: 'Zen is running without remote control: run "da start --restart" (tabs come back)' });
  assert.equal(off.spawned.length, 0);

  let n = 0;
  const rs = setup({ pids: () => (n++ < 3 ? [5] : []), platform: 'darwin' });
  await start({ restart: true }, rs.d);
  assert.equal(rs.out[0], "Quit Zen (Cmd+Q); your tabs come back through Zen's session restore. Waiting…");
  assert.equal(rs.spawned.length, 1);

  let nw = 0;
  const rsw = setup({ pids: () => (nw++ < 2 ? [5] : []), platform: 'win32' });
  await start({ restart: true }, rsw.d);
  assert.equal(rsw.out[0], "Quit Zen (Ctrl+Shift+Q); your tabs come back through Zen's session restore. Waiting…");
  assert.equal(rsw.spawned.length, 1);

  const stuck = setup({ pids: () => [5] });
  await assert.rejects(start({ restart: true }, stuck.d), /did not quit/);
});

test('--profile ignores a running browser and uses -no-remote', async () => {
  const s = setup({ pids: () => [5] });
  await start({ profile: '/tmp/p' }, s.d);
  assert.deepEqual(s.spawned[0], ['/x/zen', '-no-remote', '-profile', '/tmp/p', '--remote-debugging-port', '9333']);
});

test('--install passes the xpi; failure prints the fallback, runs it only on a TTY', async () => {
  const s = setup();
  await start({ install: 'a.xpi' }, s.d);
  assert.deepEqual(s.installs[0], [9333, 'Zen', path.resolve('a.xpi')]);
  assert.ok(s.out.includes('installed id@x'));
  const bad = { install: async () => { throw new Error('boom'); } };
  const n = setup(bad);
  await start({ install: 'a.xpi' }, n.d);
  assert.ok(n.out.some((l) => /install failed: boom/.test(l) && /a\.xpi/.test(l)));
  assert.ok(!n.out.some((l) => l.startsWith('run ')));
  const t = setup({ ...bad, isTTY: true, platform: 'darwin' });
  await start({ install: 'a.xpi' }, t.d);
  assert.ok(t.out.some((l) => l.startsWith('run open -a Zen ')));
  const tw = setup({ ...bad, isTTY: true, platform: 'win32' });
  await start({ install: 'a.xpi' }, tw.d);
  assert.ok(tw.out.some((l) => l.startsWith('run /x/zen ')));
});

test('parseWinPids matches executable path case-insensitively', () => {
  const out = [
    '1234\tC:\\Program Files\\Zen Browser\\zen.exe',
    '5678\tC:\\Other\\zen.exe',
    '9012\tc:\\program files\\zen browser\\zen.exe',
    'bad\tC:\\Program Files\\Zen Browser\\zen.exe',
  ].join('\r\n');
  assert.deepEqual(parseWinPids(out, 'C:\\Program Files\\Zen Browser\\zen.exe'), [1234, 9012]);
});

test('answering port held by another process, or bound wide, or unverifiable: refuse', async () => {
  const evil = setup({ pids: () => [5], remote: async () => true, listeners: () => `p77\ncevil\nu${process.getuid?.() ?? 0}\nn127.0.0.1:9333\n` });
  await assert.rejects(start({}, evil.d), /port 9333 is held by "evil" \(pid 77\), not Zen/);
  const idle = setup({ remote: async () => true, listeners: () => `p77\ncevil\nu${process.getuid?.() ?? 0}\nn127.0.0.1:9333\n` });
  await assert.rejects(start({}, idle.d), /held by "evil"/);
  const wide = setup({ pids: () => [5], remote: async () => true, listeners: () => `p5\ncx\nu${process.getuid?.() ?? 0}\nn*:9333\n` });
  await assert.rejects(start({}, wide.d), /not loopback only/);
  const nolsof = setup({ pids: () => [5], remote: async () => true, listeners: () => { throw new Error('cannot run lsof'); } });
  await assert.rejects(start({}, nolsof.d), /cannot run lsof/);
});
