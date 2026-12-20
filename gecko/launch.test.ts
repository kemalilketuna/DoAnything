import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { userPrefs, writeUserJs } from './profile.ts';
import { parseWinPids, start, type Deps } from './launch.ts';
import type { Found } from './apps.ts';

const f = (app: string, name: string): Found => ({ app: app as any, name, bin: `/x/${app}`, profileRoot: '/r', port: 9333 });
const me = process.getuid?.() ?? 0;
const setup = (over: Partial<Deps> = {}, apps = [f('zen', 'Zen')]) => {
  const home = (process.env.DOANYTHING_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dals-')));
  const sock = path.join(home, 'gecko-zen.sock');
  const out: string[] = [], spawned: string[][] = [], installs: any[] = [], removed: string[] = [];
  let up = false;
  const d: Deps = {
    installed: () => apps, pids: () => [], busy: async () => false, remote: async () => up,
    listeners: (t) => (typeof t === 'number' ? `p1\nczen\nu${me}\nn127.0.0.1:${t}\n` : `p1\nczen\nu${me}\nn${t}\n`),
    sock: () => ({ isSocket: true, uid: me, dirUid: me, dirMode: 0o40700 }),
    rm: (p) => void removed.push(p),
    spawn: (bin, args) => { spawned.push([bin, ...args]); up = true; return 1; },
    install: async (target, xpi) => { installs.push([target, xpi]); return 'id@x'; },
    run: (c, a) => { out.push(`run ${c} ${a.join(' ')}`); }, sleep: async () => {}, isTTY: false, log: (m) => out.push(m), platform: 'darwin', ...over,
  };
  return { d, out, spawned, installs, removed, home, sock, cfg: () => JSON.parse(fs.readFileSync(path.join(home, 'gecko.json'), 'utf8')) };
};

test('not running: spawns with the socket in the data dir; the config keeps no port', async () => {
  const s = setup();
  await start({}, s.d);
  assert.deepEqual(s.spawned, [['/x/zen', '--start-debugger-server', s.sock]]);
  assert.deepEqual(s.cfg().zen, { bin: '/x/zen', profileRoot: '/r' });
  assert.match(s.out.at(-1)!, /^started Zen with remote control on .*gecko-zen\.sock$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.home).mode & 0o077, 0);
});

test('a leftover socket file is removed before spawning; --port is Windows only', async () => {
  const s = setup();
  await start({}, s.d);
  assert.deepEqual(s.removed, [s.sock]); // the fake `sock` always finds a file and `remote` said no
  await assert.rejects(start({ port: 9400 }, setup().d), /--port is for Windows only/);
});

test('Windows: TCP port, next free one, error after +10, saved in the config', async () => {
  const s = setup({ platform: 'win32', busy: async (p) => p < 9335 });
  await start({}, s.d);
  assert.deepEqual(s.spawned, [['/x/zen', '--start-debugger-server', '9335']]);
  assert.equal(s.cfg().zen.port, 9335);
  const s2 = setup({ platform: 'win32', busy: async () => true });
  await assert.rejects(start({}, s2.d), /no free port in 9333\.\.9343/);
  const s3 = setup({ platform: 'win32' });
  await start({ port: 9400 }, s3.d);
  assert.equal(s3.spawned[0]![2], '9400');
});

test('app choice: several without a saved one lists them; argument wins; unknown fails', async () => {
  const s = setup({}, [f('zen', 'Zen'), f('firefox', 'Firefox')]);
  await assert.rejects(start({}, s.d), /zen\|firefox/);
  await start({ app: 'firefox' }, s.d);
  assert.equal(s.spawned[0]![0], '/x/firefox');
  assert.equal(s.spawned[0]![2], path.join(s.home, 'gecko-firefox.sock'));
  await assert.rejects(start({ app: 'nope' }, s.d), /unknown app/);
});

test('running with remote on / without / --restart', async () => {
  const on = setup({ pids: () => [5], remote: async () => true });
  await start({}, on.d);
  assert.match(on.out[0]!, /already running with remote control on .*gecko-zen\.sock/);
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

test('--profile: a second start finds the first one and says so', async () => {
  const s = setup({ remote: async () => true });
  await start({ profile: path.join(os.tmpdir(), 'x') }, s.d);
  assert.match(s.out[0]!, /^already running with remote control on /);
  assert.equal(s.out.length, 1);
  assert.equal(s.spawned.length, 0);
});

test('--profile ignores a running browser, uses -no-remote and writes the devtools prefs into the profile', async () => {
  const s = setup({ pids: () => [5] });
  const profile = path.join(s.home, 'prof');
  await start({ profile }, s.d);
  assert.deepEqual(s.spawned[0], ['/x/zen', '-no-remote', '-profile', profile, '--start-debugger-server', s.sock]);
  const js = fs.readFileSync(path.join(profile, 'user.js'), 'utf8');
  for (const k of ['devtools.debugger.remote-enabled', 'devtools.chrome.enabled', 'devtools.debugger.prompt-connection']) assert.match(js, new RegExp(`"${k}"`));
});

test('--profile keeps the installer\'s unsigned opt-in; a fresh profile gets none', async () => {
  const s = setup();
  const kept = path.join(s.home, 'kept');
  fs.mkdirSync(kept, { recursive: true });
  writeUserJs(kept, userPrefs({ allowUnsigned: true }));
  await start({ profile: kept }, s.d);
  assert.match(fs.readFileSync(path.join(kept, 'user.js'), 'utf8'), /"xpinstall\.signatures\.required", false/);
  const fresh = path.join(s.home, 'fresh');
  await start({ profile: fresh }, setup().d);
  const js = fs.readFileSync(path.join(fresh, 'user.js'), 'utf8');
  assert.match(js, /devtools\.chrome\.enabled/);
  assert.doesNotMatch(js, /xpinstall/);
});

test('the socket never appearing is a clear error that names the relaunch', async () => {
  const s = setup({ spawn: (b, a) => (s.spawned.push([b, ...a]), 1), remote: async () => false });
  await assert.rejects(start({}, s.d), /Zen did not open its DevTools server on .*gecko-zen\.sock within 10 s \(a first run can make Zen relaunch itself without the flag/);
});

test('--install passes the xpi; failure prints the fallback, runs it only on a TTY', async () => {
  const s = setup();
  await start({ install: 'a.xpi' }, s.d);
  assert.deepEqual(s.installs[0], [s.sock, path.resolve('a.xpi')]);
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

test('an answering server held by another process, in an open folder, or unverifiable: refuse', async () => {
  const held = (c: string, u = me) => (t: string | number) => `p77\nc${c}\nu${u}\nn${t}\n`;
  const evil = setup({ pids: () => [5], remote: async () => true, listeners: held('evil') });
  await assert.rejects(start({}, evil.d), /socket .*gecko-zen\.sock is held by "evil" \(pid 77\), not Zen/);
  const idle = setup({ remote: async () => true, listeners: held('evil') });
  await assert.rejects(start({}, idle.d), /held by "evil"/);
  const open = setup({ pids: () => [5], remote: async () => true, sock: () => ({ isSocket: true, uid: me, dirUid: me, dirMode: 0o40755 }) });
  await assert.rejects(start({}, open.d), /accessible to other users/);
  const other = setup({ pids: () => [5], remote: async () => true, listeners: held('zen', me + 1) });
  await assert.rejects(start({}, other.d), /held by uid/);
  // Windows keeps the port-owner check
  const wide = setup({ platform: 'win32', pids: () => [5], remote: async () => true, listeners: () => `p5\ncx\nu${me}\nn*:9333\n` });
  await assert.rejects(start({}, wide.d), /not loopback only/);
  const alien = setup({ platform: 'win32', pids: () => [5], remote: async () => true, listeners: () => { throw new Error('cannot run PowerShell'); } });
  await assert.rejects(start({}, alien.d), /cannot run PowerShell/);
});
