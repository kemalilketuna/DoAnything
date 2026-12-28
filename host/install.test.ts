import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EXTENSION_ID, FIREFOX_EXTENSION_ID, HOST_NAME } from '../shared/constants.ts';
import { APPS, onPath } from '../gecko/apps.ts';
import { install, psQuote, remove } from './install.ts';
import { BRAVE_OWN_REG_KEY, BRAVE_REG_KEY, CHROME_REG_KEY, EDGE_REG_KEY, MOZILLA_REG_KEY, createMemoryRegistry } from './winreg.ts';

const script = path.join(import.meta.dirname, 'install.ts');
const isWin = process.platform === 'win32';
// Same pick as install.ts: the PATH node when it links to this one (stable across brew upgrades), else execPath.
const pathNode = onPath('node');
const nodeBin =
  pathNode &&
  (isWin
    ? fs.realpathSync(pathNode).toLowerCase() === fs.realpathSync(process.execPath).toLowerCase()
    : fs.realpathSync(pathNode) === fs.realpathSync(process.execPath))
    ? pathNode
    : process.execPath;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dai-'));
// The simulated macOS/Linux installs write POSIX launchers from POSIX paths; on Windows the real paths are C:\..., which
// the launcher check rightly refuses. macOS and Linux CI run them for real.
const posixOnly = isWin && 'simulates a POSIX install';
// spawnSync blocks the test runner, so a test timeout could not stop it: the child gets its own (generous) cap.
const SPAWN_MS = 120_000;
const run = (home: string, ...a: string[]) =>
  spawnSync(process.execPath, [script, '--home', home, ...a], { encoding: 'utf8', timeout: SPAWN_MS });

test('install, idempotent, uninstall', () => {
  const home = tmp();
  const chrome = isWin
    ? path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data')
    : path.join(home, 'Library/Application Support/Google/Chrome');
  fs.mkdirSync(chrome, { recursive: true });
  const udd = path.join(home, 'udd');
  fs.mkdirSync(path.join(home, '.codex'));
  const block = '<!-- doanything:start -->\n## DoAnything\nold\n<!-- doanything:end -->\n';
  fs.writeFileSync(path.join(home, '.codex/AGENTS.md'), `my rules\n\n${block}`);

  for (let i = 0; i < 2; i++) assert.equal(run(home, '--user-data-dir', udd).status, 0);

  const launcher = path.join(home, '.doanything', 'bin', isWin ? 'host.cmd' : 'host');
  if (!isWin) {
    const mode = (p: string) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(launcher), 0o755);
    assert.match(
      fs.readFileSync(launcher, 'utf8'),
      new RegExp(`^#!/bin/sh\\nexport DOANYTHING_HOME="${path.join(home, '.doanything')}"\\nexec "${nodeBin}" ".*/host/host.ts"\\n$`),
    );
    assert.equal(mode(path.join(home, '.doanything')), 0o700);
    for (const d of [chrome, udd]) {
      const m = JSON.parse(fs.readFileSync(path.join(d, 'NativeMessagingHosts', `${HOST_NAME}.json`), 'utf8'));
      assert.deepEqual(m.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
      assert.equal(m.path, launcher);
    }
    assert.ok(!fs.existsSync(path.join(home, 'Library/Application Support/Chromium')));
    assert.match(fs.readlinkSync(path.join(home, '.local/bin/da')), /host\/da\.ts$/);
  } else {
    const body = fs.readFileSync(launcher, 'utf8');
    assert.ok(body.startsWith('@echo off\r\nsetlocal\r\n'));
    assert.ok(body.includes(`set "DOANYTHING_HOME=${path.join(home, '.doanything')}"\r\n`));
    assert.ok(body.includes(`"${nodeBin}" "${path.join(import.meta.dirname, 'host.ts')}"\r\n`));
    const m = JSON.parse(fs.readFileSync(path.join(home, '.doanything', 'manifests', `${HOST_NAME}.chrome.json`), 'utf8'));
    assert.deepEqual(m.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
    assert.equal(m.path, launcher);
    assert.ok(fs.readFileSync(path.join(home, '.doanything', 'bin', 'da.cmd'), 'utf8').includes('host\\da.ts'));
    assert.ok(fs.readFileSync(path.join(home, '.doanything', 'bin', 'da'), 'utf8').includes('host/da.ts'));
  }

  for (const d of ['.claude', '.agents']) assert.match(fs.readFileSync(path.join(home, d, 'skills/doanything/SKILL.md'), 'utf8'), /^---\r?\nname: doanything\r?\n/);
  // The old Codex block is gone, the user's rules stay.
  assert.equal(fs.readFileSync(path.join(home, '.codex/AGENTS.md'), 'utf8'), 'my rules\n');

  fs.mkdirSync(path.join(home, '.doanything/scripts'), { recursive: true });
  fs.writeFileSync(path.join(home, '.doanything/scripts/a.user.js'), 'x');
  assert.equal(run(home, '--user-data-dir', udd, '--uninstall').status, 0);
  assert.ok(!fs.existsSync(launcher));
  if (!isWin) {
    assert.ok(!fs.existsSync(path.join(chrome, 'NativeMessagingHosts', `${HOST_NAME}.json`)));
    assert.ok(!fs.existsSync(path.join(home, '.local/bin/da')));
  } else {
    assert.ok(!fs.existsSync(path.join(home, '.doanything', 'manifests', `${HOST_NAME}.chrome.json`)));
    assert.ok(!fs.existsSync(path.join(home, '.doanything', 'bin', 'da.cmd')));
    assert.ok(!fs.existsSync(path.join(home, '.doanything', 'bin', 'da')));
  }
  assert.ok(!fs.existsSync(path.join(home, '.claude/skills/doanything')));
  assert.ok(!fs.existsSync(path.join(home, '.agents/skills/doanything')));
  assert.equal(fs.readFileSync(path.join(home, '.codex/AGENTS.md'), 'utf8'), 'my rules\n');
  assert.ok(fs.existsSync(path.join(home, '.doanything/scripts/a.user.js')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('refuses to overwrite a foreign da shim/file', () => {
  const home = tmp();
  const target = isWin ? path.join(home, '.doanything', 'bin', 'da.cmd') : path.join(home, '.local', 'bin', 'da');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'mine');
  const r = run(home);
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), 'mine');
  fs.rmSync(home, { recursive: true, force: true });
});

test('gecko: manifest, launcher, user.js, idempotent, uninstall', () => {
  const home = tmp();
  const mac = process.platform === 'darwin';
  const root = isWin
    ? path.join(home, 'AppData', 'Roaming', 'zen')
    : path.join(home, mac ? 'Library/Application Support/zen' : '.zen');
  const prof = path.join(root, 'abc.Default');
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles.ini'), '[Profile0]\nName=d\nIsRelative=1\nPath=abc.Default\nDefault=1\n');
  fs.writeFileSync(path.join(prof, 'user.js'), 'user_pref("mine", 1);\n');
  const go = (...a: string[]) =>
    spawnSync(process.execPath, [script, '--home', home, ...a], {
      encoding: 'utf8',
      env: { ...process.env, DOANYTHING_APPS: 'zen' },
      timeout: SPAWN_MS,
    });
  const nm = isWin
    ? path.join(home, '.doanything', 'manifests', `${HOST_NAME}.gecko.json`)
    : path.join(home, mac ? 'Library/Application Support/Mozilla/NativeMessagingHosts' : '.mozilla/native-messaging-hosts', `${HOST_NAME}.json`);
  const gl = path.join(home, '.doanything', 'bin', isWin ? 'host-gecko.cmd' : 'host-gecko');
  const uj = path.join(prof, 'user.js');

  for (let i = 0; i < 2; i++) assert.equal(go().status, 0);
  const m = JSON.parse(fs.readFileSync(nm, 'utf8'));
  assert.deepEqual(m.allowed_extensions, [FIREFOX_EXTENSION_ID]);
  assert.equal(m.path, gl);
  assert.equal(m.allowed_origins, undefined);
  if (!isWin) {
    assert.equal(fs.statSync(gl).mode & 0o777, 0o755);
    assert.match(fs.readFileSync(gl, 'utf8'), /^#!\/bin\/sh\nexport DOANYTHING_HOME=".*"\nexport DOANYTHING_BROWSER=gecko\nexec /);
    assert.ok(!fs.readFileSync(path.join(home, '.doanything/bin/host'), 'utf8').includes('DOANYTHING_BROWSER'));
  } else {
    const body = fs.readFileSync(gl, 'utf8');
    assert.ok(body.startsWith('@echo off\r\nsetlocal\r\n'));
    assert.ok(body.includes('set "DOANYTHING_BROWSER=gecko"\r\n'));
    assert.ok(!fs.readFileSync(path.join(home, '.doanything', 'bin', 'host.cmd'), 'utf8').includes('DOANYTHING_BROWSER'));
  }
  let js = fs.readFileSync(uj, 'utf8');
  assert.match(js, /devtools\.debugger\.remote-enabled/);
  assert.ok(!js.includes('xpinstall'));
  assert.equal(js.split('doanything:start').length, 2);

  assert.equal(go('--allow-unsigned').status, 0);
  js = fs.readFileSync(uj, 'utf8');
  assert.match(js, /xpinstall\.signatures\.required", false/);
  assert.ok(js.startsWith('user_pref("mine", 1);\n'));

  const cmd = `"${nodeBin}" "${path.join(import.meta.dirname, 'da.ts')}" start zen`;
  const la = isWin
    ? path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Zen (DoAnything).lnk')
    : path.join(home, mac ? 'Applications/Zen (DoAnything).app' : '.local/share/applications/doanything-zen.desktop');
  assert.ok(fs.existsSync(la));
  if (!isWin && !mac) assert.ok(fs.readFileSync(la, 'utf8').includes(`\nExec=${cmd}\n`));
  else if (mac) {
    const src = spawnSync('osadecompile', [path.join(la, 'Contents/Resources/Scripts/main.scpt')], { encoding: 'utf8' }).stdout;
    assert.ok(src.includes(cmd.replace(/"/g, '\\"')), src);
    assert.match(src, /display alert "DoAnything" message msg/);
  }

  assert.equal(go('--uninstall').status, 0);
  assert.ok(!fs.existsSync(nm) && !fs.existsSync(gl) && !fs.existsSync(la));
  assert.equal(fs.readFileSync(uj, 'utf8'), 'user_pref("mine", 1);\n');
  fs.rmSync(home, { recursive: true, force: true });
});

test('macOS: the Chrome launcher has Chrome\'s icon and a valid signature', { skip: !fs.existsSync('/Applications/Google Chrome.app') && 'needs Chrome on macOS' }, () => {
  const home = tmp();
  const r = spawnSync(process.execPath, [script, '--home', home], { encoding: 'utf8', env: { ...process.env, DOANYTHING_APPS: 'chrome' }, timeout: SPAWN_MS });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /default icon/);
  const app = path.join(home, 'Applications/Google Chrome (DoAnything).app');
  const icon = (p: string) => fs.readFileSync(path.join(p, 'Contents/Resources/Assets.car'));
  assert.ok(icon(app).equals(icon('/Applications/Google Chrome.app')));
  assert.equal(spawnSync('codesign', ['--verify', '--strict', app]).status, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('gecko: no profile is skipped, no gecko app writes no manifest', () => {
  const home = tmp();
  const r = spawnSync(process.execPath, [script, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DOANYTHING_APPS: 'zen' },
    timeout: SPAWN_MS,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /no default profile/);
  const none = tmp();
  spawnSync(process.execPath, [script, '--home', none], {
    encoding: 'utf8',
    env: { ...process.env, DOANYTHING_APPS: 'none' },
    timeout: SPAWN_MS,
  });
  assert.ok(!fs.existsSync(path.join(none, '.doanything', 'bin', isWin ? 'host-gecko.cmd' : 'host-gecko')));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(none, { recursive: true, force: true });
});

test('install removes an AGENTS.md that held only our old block', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex/AGENTS.md'), '<!-- doanything:start -->\nx\n<!-- doanything:end -->\n');
  assert.equal(run(home).status, 0);
  assert.ok(!fs.existsSync(path.join(home, '.codex/AGENTS.md')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32 (mock registry): Chrome, Edge, Zen install, idempotent, uninstall', () => {
  const home = tmp();
  const reg = createMemoryRegistry();
  const shortcuts: { target: string; args: string; out: string }[] = [];
  const logs: string[] = [];

  fs.mkdirSync(path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'), { recursive: true });
  fs.mkdirSync(path.join(home, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'), { recursive: true });
  const zenRoot = path.join(home, 'AppData', 'Roaming', 'zen');
  const zenProf = path.join(zenRoot, 'p1.default');
  fs.mkdirSync(zenProf, { recursive: true });
  fs.writeFileSync(path.join(zenRoot, 'profiles.ini'), '[Profile0]\nIsRelative=1\nPath=p1.default\nDefault=1\n');

  const opts = {
    home,
    homeOpt: true,
    platform: 'win32' as const,
    env: { DOANYTHING_APPS: 'zen,chrome', PATH: '' },
    registry: reg,
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    log: (m: string) => logs.push(m),
    createShortcut: (target: string, args: string, out: string) => {
      shortcuts.push({ target, args, out });
      const fsOut = isWin ? out : out.replace(/\\/g, '/');
      fs.writeFileSync(fsOut, 'fake-lnk');
      return { ok: true };
    },
  };

  for (let i = 0; i < 2; i++) install(opts);

  const p = path.win32;
  const chromeManifest = p.join(home, '.doanything', 'manifests', `${HOST_NAME}.chrome.json`);
  const edgeManifest = p.join(home, '.doanything', 'manifests', `${HOST_NAME}.edge.json`);
  const geckoManifest = p.join(home, '.doanything', 'manifests', `${HOST_NAME}.gecko.json`);
  assert.equal(reg.read(CHROME_REG_KEY), chromeManifest);
  assert.equal(reg.read(EDGE_REG_KEY), edgeManifest);
  assert.equal(reg.read(MOZILLA_REG_KEY), geckoManifest);

  const readFile = (winP: string) => fs.readFileSync(isWin ? winP : winP.replace(/\\/g, '/'), 'utf8');
  const hostCmd = readFile(p.join(home, '.doanything', 'bin', 'host.cmd'));
  const edgeCmd = readFile(p.join(home, '.doanything', 'bin', 'host-edge.cmd'));
  const geckoCmd = readFile(p.join(home, '.doanything', 'bin', 'host-gecko.cmd'));

  for (const body of [hostCmd, edgeCmd, geckoCmd]) {
    assert.ok(body.startsWith('@echo off\r\nsetlocal\r\n'));
    assert.ok(body.includes('"C:\\Program Files\\nodejs\\node.exe" '));
  }
  assert.ok(!hostCmd.includes('DOANYTHING_BROWSER'));
  assert.ok(edgeCmd.includes('set "DOANYTHING_BROWSER=edge"\r\n'));
  assert.ok(geckoCmd.includes('set "DOANYTHING_BROWSER=gecko"\r\n'));
  // One Gecko app: the launcher names it, so the host needs no PowerShell parent lookup.
  assert.ok(geckoCmd.includes('set "DOANYTHING_GECKO_APP=zen"\r\n'));
  // No Brave here: nothing registered for it.
  assert.equal(reg.read(BRAVE_REG_KEY), undefined);
  assert.ok(!fs.existsSync(path.join(home, '.doanything', 'bin', 'host-brave.cmd')));

  const cm = JSON.parse(readFile(chromeManifest));
  const em = JSON.parse(readFile(edgeManifest));
  const gm = JSON.parse(readFile(geckoManifest));
  assert.equal(cm.path, p.join(home, '.doanything', 'bin', 'host.cmd'));
  assert.deepEqual(cm.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  assert.equal(em.path, p.join(home, '.doanything', 'bin', 'host-edge.cmd'));
  assert.deepEqual(em.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  assert.equal(gm.path, p.join(home, '.doanything', 'bin', 'host-gecko.cmd'));
  assert.deepEqual(gm.allowed_extensions, [FIREFOX_EXTENSION_ID]);

  const daCmd = readFile(p.join(home, '.doanything', 'bin', 'da.cmd'));
  const daSh = readFile(p.join(home, '.doanything', 'bin', 'da'));
  assert.ok(daCmd.startsWith('@echo off\r\n'));
  assert.ok(daCmd.includes('"C:\\Program Files\\nodejs\\node.exe" ') && daCmd.includes('%*'));
  assert.ok(daSh.startsWith('#!/bin/sh\n') && daSh.includes("exec 'C:/Program Files/nodejs/node.exe'"));

  assert.equal(shortcuts.length, 4);
  assert.equal(shortcuts[0]!.target, 'C:\\Program Files\\nodejs\\node.exe');
  assert.match(shortcuts[0]!.args, /host\\da\.ts" start zen$/);
  assert.ok(shortcuts[0]!.out.endsWith('Start Menu\\Programs\\Zen (DoAnything).lnk'));
  assert.match(shortcuts[1]!.args, /host\\da\.ts" start chrome$/);
  assert.ok(shortcuts[1]!.out.endsWith('Start Menu\\Programs\\Google Chrome (DoAnything).lnk'));

  // Uninstall removes registry keys, launchers, manifests, shims, shortcut, keeps scripts/
  fs.mkdirSync(path.join(home, '.doanything', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(home, '.doanything', 'scripts', 'keep.user.js'), 'x');
  remove(opts);
  assert.deepEqual(reg.dump(), {});
  for (const rel of [
    '.doanything/bin/host.cmd',
    '.doanything/bin/host-edge.cmd',
    '.doanything/bin/host-gecko.cmd',
    '.doanything/bin/da.cmd',
    '.doanything/bin/da',
    `.doanything/manifests/${HOST_NAME}.chrome.json`,
    `.doanything/manifests/${HOST_NAME}.edge.json`,
    `.doanything/manifests/${HOST_NAME}.gecko.json`,
    'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Zen (DoAnything).lnk',
    'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Google Chrome (DoAnything).lnk',
  ]) {
    assert.ok(!fs.existsSync(path.join(home, rel)), `should be removed: ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(home, '.doanything', 'scripts', 'keep.user.js')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32 (mock registry): refuses to overwrite foreign da.cmd and da shims', () => {
  const home = tmp();
  const binDir = path.join(home, '.doanything', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'da.cmd'), '@echo off\r\necho foreign\r\n');
  const reg = createMemoryRegistry();
  const opts = { home, homeOpt: true, platform: 'win32' as const, env: { DOANYTHING_APPS: 'none' }, registry: reg, log: () => {} };
  assert.throws(() => install(opts), /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(binDir, 'da.cmd'), 'utf8'), '@echo off\r\necho foreign\r\n');
  // Uninstall must not remove the foreign da.cmd either
  remove(opts);
  assert.equal(fs.readFileSync(path.join(binDir, 'da.cmd'), 'utf8'), '@echo off\r\necho foreign\r\n');
  fs.rmSync(home, { recursive: true, force: true });
});

test('posix: Edge detected gets host-edge launcher and its own manifest', { skip: posixOnly }, () => {
  const home = tmp();
  const edge = path.join(home, 'Library/Application Support/Microsoft Edge');
  fs.mkdirSync(edge, { recursive: true });
  const opts = { home, homeOpt: true, platform: 'darwin' as const, env: { DOANYTHING_APPS: 'none', PATH: '' }, log: () => {} };
  install(opts);
  const edgeLauncher = path.posix.join(home, '.doanything/bin/host-edge'); // as install.ts writes it (posix join)
  const edgeManifest = path.join(edge, 'NativeMessagingHosts', `${HOST_NAME}.json`);
  assert.ok(fs.existsSync(edgeLauncher));
  assert.match(fs.readFileSync(edgeLauncher, 'utf8'), /export DOANYTHING_BROWSER=edge\nexec /);
  const m = JSON.parse(fs.readFileSync(edgeManifest, 'utf8'));
  assert.equal(m.path, edgeLauncher);
  assert.deepEqual(m.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  remove(opts);
  assert.ok(!fs.existsSync(edgeLauncher));
  assert.ok(!fs.existsSync(edgeManifest));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32 (mock registry): detects Edge and Chrome by exe when User Data does not exist yet', () => {
  const home = tmp();
  const pf = path.join(home, 'PF');
  const pf86 = path.join(home, 'PF86');
  const chromeExe = path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe');
  const edgeExe = path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  fs.mkdirSync(path.dirname(chromeExe), { recursive: true });
  fs.mkdirSync(path.dirname(edgeExe), { recursive: true });
  fs.writeFileSync(chromeExe, '');
  fs.writeFileSync(edgeExe, '');

  const reg = createMemoryRegistry();
  const opts = {
    home,
    homeOpt: true,
    platform: 'win32' as const,
    env: { DOANYTHING_APPS: 'none', ProgramFiles: pf, 'ProgramFiles(x86)': pf86, PATH: '' },
    registry: reg,
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    log: () => {},
  };
  install(opts);

  const p = path.win32;
  assert.equal(reg.read(CHROME_REG_KEY), p.join(home, '.doanything', 'manifests', `${HOST_NAME}.chrome.json`));
  assert.equal(reg.read(EDGE_REG_KEY), p.join(home, '.doanything', 'manifests', `${HOST_NAME}.edge.json`));
  assert.ok(fs.existsSync(path.join(home, '.doanything', 'bin', 'host-edge.cmd')));

  remove(opts);
  assert.deepEqual(reg.dump(), {});
  fs.rmSync(home, { recursive: true, force: true });
});

const winOpts = (home: string, env: Record<string, string>, reg = createMemoryRegistry()) => ({
  home,
  homeOpt: true,
  platform: 'win32' as const,
  env: { DOANYTHING_APPS: 'none', PATH: '', ...env },
  registry: reg,
  nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
  log: () => {},
});
const winRead = (winP: string) => fs.readFileSync(isWin ? winP : winP.replace(/\\/g, '/'), 'utf8');

test('win32 (mock registry): Brave gets host-brave.cmd, its own manifest, the Chromium and Brave keys', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'User Data'), { recursive: true });
  const reg = createMemoryRegistry();
  const opts = winOpts(home, {}, reg);
  for (let i = 0; i < 2; i++) install(opts);

  const p = path.win32;
  const braveManifest = p.join(home, '.doanything', 'manifests', `${HOST_NAME}.brave.json`);
  const braveCmd = p.join(home, '.doanything', 'bin', 'host-brave.cmd');
  // Brave reads HKCU\Software\Chromium\NativeMessagingHosts (it is Chromium-branded), not Chrome's or its own key.
  assert.equal(BRAVE_REG_KEY, `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`);
  assert.equal(BRAVE_OWN_REG_KEY, `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`);
  assert.deepEqual(reg.dump(), { [BRAVE_REG_KEY]: braveManifest, [BRAVE_OWN_REG_KEY]: braveManifest });
  assert.equal(reg.read(CHROME_REG_KEY), undefined); // Chrome is not installed: its key stays Chrome's to set

  const body = winRead(braveCmd);
  assert.ok(body.startsWith('@echo off\r\nsetlocal\r\n'));
  assert.ok(body.includes('set "DOANYTHING_BROWSER=brave"\r\n'));
  assert.ok(body.includes('"C:\\Program Files\\nodejs\\node.exe" '));
  const m = JSON.parse(winRead(braveManifest));
  assert.equal(m.path, braveCmd);
  assert.deepEqual(m.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  assert.ok(!winRead(p.join(home, '.doanything', 'bin', 'host.cmd')).includes('DOANYTHING_BROWSER'));

  remove(opts);
  assert.deepEqual(reg.dump(), {});
  assert.ok(!fs.existsSync(path.join(home, '.doanything', 'bin', 'host-brave.cmd')));
  assert.ok(!fs.existsSync(path.join(home, '.doanything', 'manifests', `${HOST_NAME}.brave.json`)));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32 (mock registry): Brave next to Chrome and Edge keeps every browser on its own key and launcher', () => {
  const home = tmp();
  for (const d of [['Google', 'Chrome'], ['Microsoft', 'Edge'], ['BraveSoftware', 'Brave-Browser']]) {
    fs.mkdirSync(path.join(home, 'AppData', 'Local', ...d, 'User Data'), { recursive: true });
  }
  const reg = createMemoryRegistry();
  install(winOpts(home, {}, reg));
  const p = path.win32;
  const man = (b: string) => p.join(home, '.doanything', 'manifests', `${HOST_NAME}.${b}.json`);
  assert.equal(reg.read(CHROME_REG_KEY), man('chrome'));
  assert.equal(reg.read(EDGE_REG_KEY), man('edge'));
  assert.equal(reg.read(BRAVE_REG_KEY), man('brave'));
  assert.equal(JSON.parse(winRead(man('chrome'))).path, p.join(home, '.doanything', 'bin', 'host.cmd'));
  assert.equal(JSON.parse(winRead(man('edge'))).path, p.join(home, '.doanything', 'bin', 'host-edge.cmd'));
  assert.equal(JSON.parse(winRead(man('brave'))).path, p.join(home, '.doanything', 'bin', 'host-brave.cmd'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32 (mock registry): detects Brave by brave.exe (Program Files, x86, LOCALAPPDATA) without User Data', () => {
  for (const where of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'] as const) {
    const home = tmp();
    const root = path.join(home, where.replace(/[()]/g, ''));
    const exe = path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    const env: Record<string, string> = { ProgramFiles: path.join(home, 'none1'), 'ProgramFiles(x86)': path.join(home, 'none2') };
    if (where !== 'LOCALAPPDATA') env[where] = root;
    // --home installs read LOCALAPPDATA as <home>\AppData\Local.
    else fs.renameSync(root, (fs.mkdirSync(path.join(home, 'AppData'), { recursive: true }), path.join(home, 'AppData', 'Local')));
    const reg = createMemoryRegistry();
    install(winOpts(home, env, reg));
    assert.equal(reg.read(BRAVE_REG_KEY), path.win32.join(home, '.doanything', 'manifests', `${HOST_NAME}.brave.json`), where);
    assert.ok(fs.existsSync(path.join(home, '.doanything', 'bin', 'host-brave.cmd')), where);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('win32 (mock registry): no Gecko hint when several Gecko apps are installed', () => {
  const home = tmp();
  const reg = createMemoryRegistry();
  install({ ...winOpts(home, { DOANYTHING_APPS: 'zen,firefox' }, reg), createShortcut: () => ({ ok: true }) });
  const geckoCmd = winRead(path.win32.join(home, '.doanything', 'bin', 'host-gecko.cmd'));
  assert.ok(geckoCmd.includes('set "DOANYTHING_BROWSER=gecko"\r\n'));
  assert.ok(!geckoCmd.includes('DOANYTHING_GECKO_APP'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('posix: Gecko launchers never get the Windows-only app hint', { skip: posixOnly }, () => {
  const home = tmp();
  const opts = { home, homeOpt: true, platform: 'linux' as const, env: { DOANYTHING_APPS: 'zen', PATH: '' }, log: () => {} };
  install(opts);
  assert.ok(!fs.readFileSync(path.join(home, '.doanything/bin/host-gecko'), 'utf8').includes('DOANYTHING_GECKO_APP'));
  remove(opts);
  fs.rmSync(home, { recursive: true, force: true });
});

test('posix (Linux): Brave gets host-brave and a manifest in its own folder; Chrome\'s launcher is unchanged', { skip: posixOnly }, () => {
  const home = tmp();
  const brave = path.join(home, '.config/BraveSoftware/Brave-Browser');
  const chrome = path.join(home, '.config/google-chrome');
  fs.mkdirSync(brave, { recursive: true });
  fs.mkdirSync(chrome, { recursive: true });
  const opts = { home, homeOpt: true, platform: 'linux' as const, env: { DOANYTHING_APPS: 'none', PATH: '' }, log: () => {} };
  install(opts);
  const braveLauncher = path.posix.join(home, '.doanything/bin/host-brave');
  const braveManifest = path.join(brave, 'NativeMessagingHosts', `${HOST_NAME}.json`);
  assert.match(fs.readFileSync(braveLauncher, 'utf8'), /export DOANYTHING_BROWSER=brave\nexec /);
  const m = JSON.parse(fs.readFileSync(braveManifest, 'utf8'));
  assert.equal(m.path, braveLauncher);
  assert.deepEqual(m.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  assert.ok(!fs.readFileSync(path.join(home, '.doanything/bin/host'), 'utf8').includes('DOANYTHING_BROWSER'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(chrome, 'NativeMessagingHosts', `${HOST_NAME}.json`), 'utf8')).path, path.posix.join(home, '.doanything/bin/host'));
  remove(opts);
  assert.ok(!fs.existsSync(braveLauncher));
  assert.ok(!fs.existsSync(braveManifest));
  fs.rmSync(home, { recursive: true, force: true });
});

test('posix (macOS): Brave reads Chrome\'s folder, so the shared host launcher tells them apart', { skip: posixOnly }, () => {
  const home = tmp();
  const brave = path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser');
  fs.mkdirSync(brave, { recursive: true }); // Chrome itself is not installed
  const opts = { home, homeOpt: true, platform: 'darwin' as const, env: { DOANYTHING_APPS: 'none', PATH: '' }, log: () => {} };
  install(opts);
  const host = path.posix.join(home, '.doanything/bin/host');
  const shared = path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts', `${HOST_NAME}.json`);
  const own = path.join(brave, 'NativeMessagingHosts', `${HOST_NAME}.json`);
  assert.match(fs.readFileSync(host, 'utf8'), /\nexport DOANYTHING_BROWSER=chrome-or-brave\nexec /);
  assert.equal(JSON.parse(fs.readFileSync(shared, 'utf8')).path, host);
  assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).path, path.posix.join(home, '.doanything/bin/host-brave'));
  remove(opts);
  assert.ok(!fs.existsSync(shared) && !fs.existsSync(own) && !fs.existsSync(host));
  assert.ok(!fs.existsSync(path.join(home, '.doanything/bin/host-brave')));

  // Without Brave the Chrome launcher stays exactly as before.
  const home2 = tmp();
  fs.mkdirSync(path.join(home2, 'Library/Application Support/Google/Chrome'), { recursive: true });
  install({ ...opts, home: home2 });
  assert.ok(!fs.readFileSync(path.join(home2, '.doanything/bin/host'), 'utf8').includes('DOANYTHING_BROWSER'));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(home2, { recursive: true, force: true });
});

test('with the Claude Code plugin installed, no second Claude skill copy', () => {
  const home = tmp();
  assert.equal(run(home).status, 0);
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/doanything/SKILL.md')));
  fs.mkdirSync(path.join(home, '.claude/plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'doanything@doanything': [] } }));
  assert.equal(run(home).status, 0);
  assert.ok(!fs.existsSync(path.join(home, '.claude/skills/doanything')));
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/doanything/SKILL.md')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('refuses a path that could break out of the launcher quoting', { skip: isWin && 'POSIX shell quoting' }, () => {
  const home = tmp();
  const r = run(path.join(home, 'a$(touch pwned)b'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to write/);
  assert.ok(!fs.existsSync(path.join(home, 'a$(touch pwned)b/.doanything/bin/host')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32: refuses a path with % (cmd expands it in the launcher)', () => {
  const home = tmp();
  assert.throws(
    () => install({ home, homeOpt: true, platform: 'win32', env: { PATH: '' }, registry: createMemoryRegistry(), nodeBin: 'C:\\a%PATH%b\\node.exe', log: () => {} }),
    /refusing to write/,
  );
  assert.ok(!fs.existsSync(path.join(home, '.doanything')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('psQuote doubles every quote PowerShell ends a single-quoted string at', () => {
  assert.equal(psQuote("O'Neil"), "'O''Neil'");
  assert.equal(psQuote('x\u2019;calc;\u2018'), "'x\u2019\u2019;calc;\u2018\u2018'");
});

test('win32: the Git Bash da shim single-quotes paths ($ and backticks are legal on Windows)', () => {
  const home = tmp();
  install({ home, homeOpt: true, platform: 'win32', env: { PATH: '' }, registry: createMemoryRegistry(), nodeBin: "C:\\a$(x)`y`'z\\node.exe", log: () => {} });
  const shim = fs.readFileSync(path.join(home, '.doanything', 'bin', 'da'), 'utf8');
  assert.match(shim, /\nexec 'C:\/a\$\(x\)`y`'\\''z\/node\.exe' '[^']*\/host\/da\.ts' "\$@"\n$/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('win32: a compiled install launches da.exe everywhere, and a Node run can uninstall it', () => {
  const home = tmp();
  const zen = path.join(home, 'AppData', 'Roaming', 'zen');
  fs.mkdirSync(zen, { recursive: true });
  const shortcuts: string[][] = [];
  const opts = {
    home, homeOpt: true, platform: 'win32' as const, env: { PATH: '', DOANYTHING_APPS: 'zen' }, registry: createMemoryRegistry(),
    nodeBin: 'C:\\node.exe', log: () => {}, createShortcut: (...a: string[]) => (shortcuts.push(a), { ok: true }),
  };
  install({ ...opts, compiled: true });
  const bin = path.win32.join(path.join(import.meta.dirname, '..'), 'dist', 'da.exe');
  const read = (f: string) => fs.readFileSync(path.join(home, '.doanything', 'bin', f), 'utf8');
  for (const f of ['host.cmd', 'host-gecko.cmd']) assert.ok(read(f).endsWith(`\r\n"${bin}" "__host"\r\n`), read(f));
  assert.ok(read('da.cmd').endsWith(`\r\n"${bin}" %*\r\n`), read('da.cmd'));
  assert.ok(read('da').endsWith(`\nexec '${bin.replace(/\\/g, '/')}' "$@"\n`), read('da'));
  assert.deepEqual(shortcuts.map((a) => a.slice(0, 2)), [[bin, 'start zen']]);
  remove(opts);
  for (const f of ['host.cmd', 'da.cmd', 'da']) assert.ok(!fs.existsSync(path.join(home, '.doanything', 'bin', f)), f);
  fs.rmSync(home, { recursive: true, force: true });
});

test('install.sh and install.ps1 look for the same Gecko browsers as gecko/apps.ts', () => {
  const read = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf8').replaceAll('\r\n', '\n'); // Git on Windows
  const base = { ProgramFiles: '$Pf', 'ProgramFiles(x86)': '$Pf86', LOCALAPPDATA: '$LocalApp' };
  for (const [app, a] of Object.entries(APPS)) {
    assert.ok(read('install.sh').includes(`\n${app}|${a.mac.app}|${a.linux.bin}\n`), `install.sh: ${app}`);
    const bins = a.win.bins.map((b) => `"${base[b.base]}\\${b.rel}"`).join(', ');
    assert.ok(read('install.ps1').includes(`@('${app}', @(${bins}), '${a.win.pathBin ?? ''}')`), `install.ps1: ${app}`);
  }
});
