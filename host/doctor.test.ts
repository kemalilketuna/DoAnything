import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXTENSION_ID, FIREFOX_EXTENSION_ID } from '../shared/constants.ts';
import { doctor, type Deps } from './doctor.ts';
import type { Browser } from './endpoint.ts';
import { BRAVE_REG_KEY, CHROME_REG_KEY, EDGE_REG_KEY, MOZILLA_REG_KEY } from './winreg.ts';

const zen = { app: 'zen', name: 'Zen', bin: '/z', profileRoot: '/h/zenroot', port: 9333 } as const;
const files: Record<string, string> = {
  '/h/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.doanything.host.json': JSON.stringify({ path: '/h/.doanything/bin/host', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
  '/h/Library/Application Support/Mozilla/NativeMessagingHosts/com.doanything.host.json': JSON.stringify({ path: '/h/.doanything/bin/host-gecko', allowed_extensions: [FIREFOX_EXTENSION_ID] }),
  '/h/.doanything/bin/host': 'exec "/bin/node" "/r/host/host.ts"\n',
  '/h/.doanything/bin/host-gecko': 'export DOANYTHING_BROWSER=gecko\nexec "/bin/node" "/r/host/host.ts"\n',
  '/h/zenprof/user.js': '// doanything:start\nuser_pref("xpinstall.signatures.required", false);\n// doanything:end\n',
};
const ok = { browser: 'x', version: '0.1.0', userScriptsAvailable: true };
// One connected profile, `p`, per browser; `status` undefined: its extension does not answer.
const up = (status: typeof ok | undefined, only: Partial<Record<Browser, { browser: string; version: string; userScriptsAvailable: boolean } | undefined>> = {}): Deps['profiles'] => async (b) => [{ label: 'p', status: b in only ? only[b] : status }];
const base = (o: Partial<Deps> = {}): Deps => ({
  home: '/h', platform: 'darwin', geckoApps: [zen], ports: { zen: 1 },
  exists: (p) => p in files || p === '/bin/node' || p.endsWith('Google/Chrome'),
  read: (p) => files[p],
  profile: () => '/h/zenprof',
  profiles: up(ok), remote: async () => true,
  node: '22.18.0', daOnPath: true, repoVersion: '0.1.0', syncConfigured: true, ...o,
});

test('all green', async () => {
  const r = await doctor(base());
  assert.equal(r.ok, true);
  assert.ok(r.lines.every((l) => /^[✓i]/.test(l)), r.lines.join('\n'));
});

test('each failing check prints its fix', async () => {
  const r = await doctor(base({
    exists: (p) => p.endsWith('Google/Chrome'), read: () => undefined, profile: () => undefined,
    profiles: async (b) => (b === 'chrome' ? [{ label: 'p', status: { ...ok, userScriptsAvailable: false } }] : []), remote: async () => false,
  }));
  const t = r.lines.join('\n');
  assert.equal(r.ok, false);
  assert.match(t, /chrome: native manifest FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
  assert.match(t, /chrome\/p: userScripts granted FIX: turn on "Allow User Scripts"/);
  assert.match(t, /zen: user\.js block FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
  assert.match(t, /zen: remote control FIX: da start zen --restart/);
  assert.match(t, /zen: host connected FIX: da start zen/);
});

test('extension not connected when the host is up but status fails', async () => {
  const r = await doctor(base({ geckoApps: [zen], profiles: up(ok, { zen: undefined }) }));
  assert.match(r.lines.join('\n'), /zen\/p: extension connected FIX/);
  assert.equal(r.ok, false);
});

test('each connected profile gets its own lines', async () => {
  const r = await doctor(base({ profiles: async (b) => (b === 'chrome' ? [{ label: 'me@a.com', status: ok }, { label: 'work', status: undefined }] : [{ label: 'p', status: ok }]) }));
  const t = r.lines.join('\n');
  assert.match(t, /✓ chrome\/me@a\.com: host connected[^]*✓ chrome\/me@a\.com: userScripts granted[^]*✓ chrome\/work: host connected[^]*✗ chrome\/work: extension connected FIX/);
});

test('uninstalled browsers are skipped and do not fail', async () => {
  const r = await doctor(base({ geckoApps: [], exists: () => false }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines.map((l) => l.slice(0, 1)), ['✓', '✓', '-', '-', 'i']);
});

test('setup checks: node, da, version, ids, unsigned pref, sync info', async () => {
  const bad = JSON.stringify({ path: '/h/.doanything/bin/host-gecko', allowed_extensions: ['other'] });
  const r = await doctor(base({
    node: '22.17.9', daOnPath: false, syncConfigured: false,
    profiles: up({ ...ok, version: '0.0.1' }),
    read: (p) => (p.endsWith('Mozilla/NativeMessagingHosts/com.doanything.host.json') ? bad : p.endsWith('user.js') ? '// doanything:start\n// doanything:end' : files[p]),
  }));
  const t = r.lines.join('\n');
  assert.match(t, /node: v22\.17\.9.*FIX: install a newer Node/);
  assert.match(t, /da: on PATH FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
  assert.match(t, /zen\/p: extension version 0\.0\.1 \(repo 0\.1\.0\) FIX: da start zen --install <xpi>/);
  assert.match(t, /zen: native manifest FIX/);
  assert.match(t, /zen: unsigned add-ons allowed FIX/);
  assert.match(t, /chrome\/p: extension version .*FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh, then reload/);
  assert.match(t, /i sync: not configured/);
  assert.equal((await doctor(base({ syncConfigured: false }))).ok, true);
  assert.match((await doctor(base({ syncConfigured: undefined }))).lines.join('\n'), /i sync: unknown/);
  assert.match((await doctor(base({ syncConfigured: true }))).lines.join('\n'), /i sync: configured/);
  assert.match((await doctor(base({ profiles: up({ ...ok, userScriptsAvailable: false }) }))).lines.join('\n'), /chrome\/p: userScripts granted FIX: turn on "Allow User Scripts"/);
});

test('the compiled da: no node line, its launcher counts while the binary is there', async () => {
  const bin = 'exec "/r/dist/da" "__host"\n';
  const read = (p: string) => (p.includes('/bin/host') ? bin : files[p]);
  const exists = (p: string) => p in files || p.endsWith('Google/Chrome');
  const r = await doctor(base({ node: undefined, read, exists: (p) => exists(p) || p === '/r/dist/da' }));
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.includes('node')));
  assert.match((await doctor(base({ node: undefined, read, exists }))).lines.join('\n'), /✗ chrome: native manifest/);
  const cmd = (body: string) => doctor(winBase({ node: undefined, read: (p) => (p.endsWith('.cmd') ? body : winFiles[p]), exists: (p) => p.endsWith('User Data') || p === 'C:\\app\\dist\\da.exe' }));
  assert.match((await cmd('@echo off\r\n"C:\\app\\dist\\da.exe" "__host"\r\n')).lines.join('\n'), /✓ chrome: native manifest/);
  assert.match((await cmd('@echo off\r\n"C:\\gone\\da.exe" "__host"\r\n')).lines.join('\n'), /✗ chrome: native manifest/);
});

test('a launcher whose node is gone fails the manifest check', async () => {
  const r = await doctor(base({ exists: (p) => p in files || p.endsWith('Google/Chrome') }));
  const t = r.lines.join('\n');
  assert.match(t, /✗ chrome: native manifest FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
  assert.match(t, /✗ zen: native manifest/);
});

test('posix: Edge installed is checked alongside Chrome', async () => {
  const edgeManifest = '/h/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.doanything.host.json';
  const edgeFiles: Record<string, string> = {
    ...files,
    [edgeManifest]: JSON.stringify({ path: '/h/.doanything/bin/host-edge', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
    '/h/.doanything/bin/host-edge': 'export DOANYTHING_BROWSER=edge\nexec "/bin/node" "/r/host/host.ts"\n',
  };
  const r = await doctor(base({
    exists: (p) => p in edgeFiles || p === '/bin/node' || p.endsWith('Google/Chrome') || p.endsWith('Microsoft Edge'),
    read: (p) => edgeFiles[p],
  }));
  assert.equal(r.ok, true);
  assert.match(r.lines.join('\n'), /✓ edge: native manifest/);
});

const winHome = 'C:\\Users\\me';
const winNode = 'C:\\Program Files\\nodejs\\node.exe';
const winZen = { app: 'zen', name: 'Zen', bin: 'C:\\Program Files\\Zen Browser\\zen.exe', profileRoot: `${winHome}\\AppData\\Roaming\\zen`, port: 9333 } as const;
const winManifests = {
  chrome: `${winHome}\\.doanything\\manifests\\com.doanything.host.chrome.json`,
  edge: `${winHome}\\.doanything\\manifests\\com.doanything.host.edge.json`,
  brave: `${winHome}\\.doanything\\manifests\\com.doanything.host.brave.json`,
  gecko: `${winHome}\\.doanything\\manifests\\com.doanything.host.gecko.json`,
};
const winFiles: Record<string, string> = {
  [winManifests.chrome]: JSON.stringify({ path: `${winHome}\\.doanything\\bin\\host.cmd`, allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
  [winManifests.edge]: JSON.stringify({ path: `${winHome}\\.doanything\\bin\\host-edge.cmd`, allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
  [winManifests.gecko]: JSON.stringify({ path: `${winHome}\\.doanything\\bin\\host-gecko.cmd`, allowed_extensions: [FIREFOX_EXTENSION_ID] }),
  [winManifests.brave]: JSON.stringify({ path: `${winHome}\\.doanything\\bin\\host-brave.cmd`, allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
  [`${winHome}\\.doanything\\bin\\host-brave.cmd`]: `@echo off\r\nsetlocal\r\nset "DOANYTHING_BROWSER=brave"\r\n"${winNode}" "C:\\repo\\host\\host.ts"\r\n`,
  [`${winHome}\\.doanything\\bin\\host.cmd`]: `@echo off\r\nsetlocal\r\n"${winNode}" "C:\\repo\\host\\host.ts"\r\n`,
  [`${winHome}\\.doanything\\bin\\host-edge.cmd`]: `@echo off\r\nsetlocal\r\nset "DOANYTHING_BROWSER=edge"\r\n"${winNode}" "C:\\repo\\host\\host.ts"\r\n`,
  [`${winHome}\\.doanything\\bin\\host-gecko.cmd`]: `@echo off\r\nsetlocal\r\nset "DOANYTHING_BROWSER=gecko"\r\n"${winNode}" "C:\\repo\\host\\host.ts"\r\n`,
  [`${winHome}\\AppData\\Roaming\\zen\\p1\\user.js`]: '// doanything:start\nuser_pref("xpinstall.signatures.required", false);\n// doanything:end\n',
};
const winRegs: Record<string, string> = {
  [CHROME_REG_KEY]: winManifests.chrome,
  [EDGE_REG_KEY]: winManifests.edge,
  [MOZILLA_REG_KEY]: winManifests.gecko,
  [BRAVE_REG_KEY]: winManifests.brave,
};
const winBase = (o: Partial<Deps> = {}): Deps => ({
  home: winHome,
  platform: 'win32',
  geckoApps: [winZen],
  ports: { zen: 9333 },
  exists: (p) =>
    p in winFiles ||
    p === winNode ||
    p === `${winHome}\\AppData\\Local\\Google\\Chrome\\User Data` ||
    p === `${winHome}\\AppData\\Local\\Microsoft\\Edge\\User Data` ||
    p === `${winHome}\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data`,
  read: (p) => winFiles[p],
  regRead: (k) => winRegs[k],
  profile: () => `${winHome}\\AppData\\Roaming\\zen\\p1`,
  profiles: up(ok),
  remote: async () => true,
  node: '22.18.0',
  daOnPath: true,
  repoVersion: '0.1.0',
  syncConfigured: true,
  env: { LOCALAPPDATA: `${winHome}\\AppData\\Local` },
  ...o,
});

test('win32: all green with Chrome, Edge, Brave, and Zen', async () => {
  const r = await doctor(winBase());
  assert.equal(r.ok, true);
  const t = r.lines.join('\n');
  assert.ok(r.lines.every((l) => /^[✓i]/.test(l)), t);
  assert.match(t, /✓ chrome: native manifest/);
  assert.match(t, /✓ edge: native manifest/);
  assert.match(t, /✓ brave: native manifest/);
  assert.match(t, /✓ zen: native manifest/);
});

test('win32: missing registry key, dangling node.exe, install.ps1 and edge://extensions fixes', async () => {
  // 1. Missing registry keys, da off PATH, Edge version mismatch & userScripts off, Zen unsigned off
  const r = await doctor(winBase({
    daOnPath: false,
    regRead: () => undefined,
    profiles: up(ok, { edge: { browser: 'edge', version: '0.0.1', userScriptsAvailable: false } }),
    read: (p) => (p.endsWith('user.js') ? '// doanything:start\n// doanything:end' : winFiles[p]),
  }));
  const t = r.lines.join('\n');
  assert.equal(r.ok, false);
  assert.match(t, /da: on PATH FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1", or add C:\\Users\\me\\\.doanything\\bin to your User PATH/);
  assert.match(t, /✗ chrome: native manifest FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1"/);
  assert.match(t, /✗ edge: native manifest FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1"/);
  assert.match(t, /✗ edge\/p: extension version 0\.0\.1 \(repo 0\.1\.0\) FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1", then reload the extension in edge:\/\/extensions/);
  assert.match(t, /✗ edge\/p: userScripts granted FIX: turn on "Allow User Scripts" \(edge:\/\/extensions, DoAnything, Details\)/);
  assert.match(t, /✗ zen: native manifest FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1"/);
  assert.match(t, /✗ zen: unsigned add-ons allowed FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1" --allow-unsigned/);

  // 2. Registry keys present, but node.exe inside .cmd launcher is missing
  const r2 = await doctor(winBase({
    exists: (p) =>
      p in winFiles ||
      p === `${winHome}\\AppData\\Local\\Google\\Chrome\\User Data` ||
      p === `${winHome}\\AppData\\Local\\Microsoft\\Edge\\User Data`,
  }));
  const t2 = r2.lines.join('\n');
  assert.equal(r2.ok, false);
  assert.match(t2, /✗ chrome: native manifest/);
  assert.match(t2, /✗ edge: native manifest/);
  assert.match(t2, /✗ zen: native manifest/);
});

test('win32: uninstalled browsers including Edge are skipped', async () => {
  const r = await doctor(winBase({ geckoApps: [], exists: () => false }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines.map((l) => l.slice(0, 1)), ['✓', '✓', '-', '-', '-', '-', 'i']);
  assert.match(r.lines.join('\n'), /- edge: not installed, skipped/);
  assert.match(r.lines.join('\n'), /- brave: not installed, skipped/);
});

test('win32: detects Edge and Chrome by exe even without User Data dir', async () => {
  const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chromeExe = `${winHome}\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe`;
  const r = await doctor(winBase({
    geckoApps: [],
    exists: (p) => p in winFiles || p === winNode || p === edgeExe || p === chromeExe,
  }));
  assert.equal(r.ok, true);
  const t = r.lines.join('\n');
  assert.match(t, /✓ chrome: installed/);
  assert.match(t, /✓ chrome: native manifest/);
  assert.match(t, /✓ edge: installed/);
  assert.match(t, /✓ edge: native manifest/);
});

const winBraveData = `${winHome}\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data`;
const winWithBrave = (o: Partial<Deps> = {}) =>
  winBase({ geckoApps: [], exists: (p) => p in winFiles || p === winNode || p === winBraveData, ...o });

test('win32: Brave all green, checked by its Chromium registry key', async () => {
  const r = await doctor(winWithBrave());
  const t = r.lines.join('\n');
  assert.equal(r.ok, true, t);
  assert.match(t, /✓ brave: installed/);
  assert.match(t, /✓ brave: native manifest/);
  assert.match(t, /✓ brave\/p: host connected/);
  assert.match(t, /✓ brave\/p: userScripts granted/);
  assert.match(t, /- chrome: not installed, skipped/);
});

test('win32: Brave failing checks print brave://extensions and install.ps1 fixes', async () => {
  const r = await doctor(winWithBrave({
    regRead: (k) => (k === BRAVE_REG_KEY ? undefined : winRegs[k]),
    profiles: up(ok, { brave: { browser: 'chrome', version: '0.0.1', userScriptsAvailable: false } }),
  }));
  const t = r.lines.join('\n');
  assert.equal(r.ok, false);
  assert.match(t, /✗ brave: native manifest FIX: powershell -ExecutionPolicy Bypass -File ".*install\.ps1"/);
  assert.match(t, /✗ brave\/p: extension version 0\.0\.1 \(repo 0\.1\.0\) FIX: .*install\.ps1", then reload the extension in brave:\/\/extensions/);
  assert.match(t, /✗ brave\/p: userScripts granted FIX: turn on "Allow User Scripts" \(brave:\/\/extensions, DoAnything, Details\)/);

  // The Chromium key pointing at Chrome's launcher would make Brave take the chrome pipe: not ok.
  const r2 = await doctor(winWithBrave({ regRead: (k) => (k === BRAVE_REG_KEY ? winManifests.chrome : winRegs[k]) }));
  assert.match(r2.lines.join('\n'), /✗ brave: native manifest/);

  const r3 = await doctor(winWithBrave({ profiles: async (b) => (b === 'brave' ? [] : up(ok)(b)) }));
  assert.match(r3.lines.join('\n'), /✗ brave: host connected FIX: open Brave with the DoAnything extension enabled/);
});

test('win32: detects Brave by brave.exe even without User Data dir', async () => {
  for (const exe of [
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    `${winHome}\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
  ]) {
    const r = await doctor(winWithBrave({ exists: (p) => p in winFiles || p === winNode || p === exe }));
    assert.match(r.lines.join('\n'), /✓ brave: installed\n✓ brave: native manifest/, exe);
  }
});

test('posix (Linux): Brave is checked in its own folder with host-brave; absent Brave prints nothing', async () => {
  const dir = '/h/.config/BraveSoftware/Brave-Browser';
  const linFiles: Record<string, string> = {
    [`${dir}/NativeMessagingHosts/com.doanything.host.json`]: JSON.stringify({ path: '/h/.doanything/bin/host-brave', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
    '/h/.doanything/bin/host-brave': 'export DOANYTHING_BROWSER=brave\nexec "/bin/node" "/r/host/host.ts"\n',
  };
  const linux = (o: Partial<Deps> = {}) =>
    base({ platform: 'linux', geckoApps: [], exists: (p) => p in linFiles || p === '/bin/node' || p === dir, read: (p) => linFiles[p], ...o });
  const r = await doctor(linux());
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /✓ brave: installed\n✓ brave: native manifest\n✓ brave\/p: host connected/);
  const bad = await doctor(linux({ read: () => undefined }));
  assert.match(bad.lines.join('\n'), /✗ brave: native manifest FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
  const none = await doctor(base({ platform: 'linux', geckoApps: [], exists: () => false }));
  assert.ok(!none.lines.join('\n').includes('brave'));
});

test('posix (macOS): Brave shares Chrome\'s manifest; the host launcher must tell them apart', async () => {
  const chromeDir = '/h/Library/Application Support/Google/Chrome';
  const braveDir = '/h/Library/Application Support/BraveSoftware/Brave-Browser';
  const macFiles: Record<string, string> = {
    ...files,
    '/h/.doanything/bin/host': 'export DOANYTHING_BROWSER=chrome-or-brave\nexec "/bin/node" "/r/host/host.ts"\n',
  };
  // Brave creates Chrome's NativeMessagingHosts folder; without "Local State" Chrome itself is not installed.
  const mac = (o: Partial<Deps> = {}, f = macFiles, chromeToo = false) =>
    base({
      geckoApps: [],
      exists: (p) => p in f || p === '/bin/node' || p === braveDir || p === chromeDir || (chromeToo && p === `${chromeDir}/Local State`),
      read: (p) => f[p],
      ...o,
    });
  const r = await doctor(mac());
  const t = r.lines.join('\n');
  assert.equal(r.ok, true, t);
  assert.match(t, /- chrome: not installed, skipped/);
  assert.match(t, /✓ brave: native manifest/);
  const both = (await doctor(mac({}, macFiles, true))).lines.join('\n');
  assert.match(both, /✓ chrome: native manifest/);
  assert.match(both, /✓ brave: native manifest/);
  // A Chrome-only launcher (installed before Brave) would put Brave on the chrome socket.
  const old = await doctor(mac({}, files));
  assert.match(old.lines.join('\n'), /✗ brave: native manifest FIX: (?:\/|[A-Za-z]:\\)\S+[/\\]install\.sh/);
});

test('remote control probes the DevTools socket in the data dir, or the configured port on Windows', async () => {
  const seen: unknown[] = [];
  await doctor(base({ remote: async (t) => (seen.push(t), true) }));
  assert.deepEqual(seen, ['/h/.doanything/gecko-zen.sock']);
  const win: unknown[] = [];
  await doctor(base({ platform: 'win32', ports: { zen: 9400 }, remote: async (t) => (win.push(t), true) }));
  assert.deepEqual(win, [9400]);
});
