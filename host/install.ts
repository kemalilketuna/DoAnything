#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_ID, FIREFOX_EXTENSION_ID, HOST_NAME } from '../shared/constants.ts';
import { APPS, installed, onPath, type App } from '../gecko/apps.ts';
import { defaultProfile, removeUserJs, userPrefs, writeUserJs } from '../gecko/profile.ts';
import { errMsg } from '../shared/error.ts';
import { assertPrivateHome, dataDirIn } from '../shared/home.ts';
import { chromeBin, copyChromeIcon } from './chrome.ts';
import { chmodIfPosix } from './store.ts';
import { braveSharedChromeDir, chromiumBrowserBins, chromiumBrowserDirs, compiled, geckoManifestDir, launcherPath, root } from './layout.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';
import {
  BRAVE_OWN_REG_KEY,
  BRAVE_REG_KEY,
  CHROME_REG_KEY,
  EDGE_REG_KEY,
  MOZILLA_REG_KEY,
  createMemoryRegistry,
  winreg,
  type Registry,
} from './winreg.ts';

// Older installs pointed Codex at the skill through a block in ~/.codex/AGENTS.md; the skill dir replaced it.
const blockRe = /<!-- doanything:start -->[\s\S]*?<!-- doanything:end -->\n?/;
const CHROME = { app: 'chrome', name: 'Google Chrome' }; // its launcher: `da start chrome`
const CMD_SHIM_MARKER = 'rem DoAnything CLI shim';
const SH_SHIM_MARKER = '# DoAnything CLI shim';

// Converts a simulated win32 path back to POSIX separators when win32 tests run on macOS/Linux.
const fsPath = (s: string) => (process.platform === 'win32' ? s : s.replace(/\\/g, '/'));
const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
// PowerShell also ends a '...' string at the typographic quotes ‘ ’ ‚ ‛, so those are doubled too.
export const psQuote = (s: string) => `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
// Single quotes in sh: nothing inside expands ($, backtick), and a ' becomes '\''.
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function defaultNodeBin(platform: NodeJS.Platform): string {
  // The PATH node when it is a link to this one (Homebrew's /opt/homebrew/bin/node): it survives `brew upgrade node`,
  // unlike execPath's versioned Cellar path. Shims (asdf, volta) resolve elsewhere and need their env, so they are skipped.
  const pathNode = onPath('node', { platform });
  if (!pathNode) return process.execPath;
  try {
    const a = fs.realpathSync(pathNode);
    const b = fs.realpathSync(process.execPath);
    return (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b) ? pathNode : process.execPath;
  } catch {
    return process.execPath;
  }
}

// A program and its fixed arguments, each double-quoted (install() refuses paths that could break out).
const quoted = (cmd: string[]) => cmd.map((a) => `"${a}"`).join(' ');

function cmdLauncher(cmd: string[], vars: [string, string][]): string {
  const lines = ['@echo off', 'setlocal'];
  for (const [k, v] of vars) lines.push(`set "${k}=${v}"`);
  lines.push(quoted(cmd));
  return lines.join('\r\n') + '\r\n';
}

function shLauncher(cmd: string[], vars: [string, string][]): string {
  const lines = ['#!/bin/sh'];
  for (const [k, v] of vars) lines.push(k === 'DOANYTHING_BROWSER' ? `export ${k}=${v}` : `export ${k}="${v}"`);
  lines.push(`exec ${quoted(cmd)}`);
  return lines.join('\n') + '\n';
}

function defaultCreateShortcut(target: string, args: string, out: string): { ok: boolean; err?: string } {
  const ps = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(out)}); $s.TargetPath = ${psQuote(target)}; $s.Arguments = ${psQuote(args)}; $s.WindowStyle = 7; $s.Save()`;
  const r = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000, // a stuck COM call must not hang the installer; the shortcut is a convenience (warning only)
  });
  return r.status === 0 ? { ok: true } : { ok: false, err: (r.stderr || r.error?.message || '').trim() };
}

export interface InstallOptions {
  home: string;
  homeOpt?: boolean;
  userDataDir?: string;
  allowUnsigned?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  registry?: Registry;
  nodeBin?: string;
  compiled?: boolean; // launch <repo>/dist/da instead of the .ts files with Node
  repo?: string;
  log?: (msg: string) => void;
  createShortcut?: (target: string, args: string, out: string) => { ok: boolean; err?: string };
}

function resolveCtx(opts: InstallOptions) {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const env = opts.env ?? process.env;
  const home = opts.home;
  const homeOpt = !!opts.homeOpt;
  const repo = opts.repo ?? root;
  const nodeBin = opts.nodeBin ?? defaultNodeBin(platform);
  const daTs = p.join(repo, 'host', 'da.ts');
  const daBin = p.join(repo, 'dist', isWin ? 'da.exe' : 'da');
  const useBin = opts.compiled ?? compiled;
  const daFile = useBin ? daBin : daTs;
  const daCmd = useBin ? [daBin] : [nodeBin, daTs];
  const hostCmd = useBin ? [daBin, '__host'] : [nodeBin, p.join(repo, 'host', 'host.ts')];
  const skillSrc = path.join(repo, 'skills', 'doanything', 'SKILL.md');
  const dataDir = dataDirIn(home, platform);
  const binDir = p.join(dataDir, 'bin');
  const manifestsDir = p.join(dataDir, 'manifests');
  const launcher = launcherPath(home, 'host', platform);
  const edgeLauncher = launcherPath(home, 'host-edge', platform);
  const braveLauncher = launcherPath(home, 'host-brave', platform);
  const geckoLauncher = launcherPath(home, 'host-gecko', platform);
  const daLink = p.join(home, '.local', 'bin', 'da');
  const daCmdShim = p.join(binDir, 'da.cmd');
  const daSh = p.join(binDir, 'da');
  const claudeSkill = p.join(home, '.claude', 'skills', 'doanything');
  // ~/.agents/skills is read by Codex, Cursor and OpenCode.
  const agentsSkill = p.join(home, '.agents', 'skills', 'doanything');
  // Installed as the Claude Code plugin, the skill is already there; a second copy would show up twice.
  const claudePlugin = () => {
    try { return 'doanything@doanything' in JSON.parse(fs.readFileSync(fsPath(p.join(home, '.claude', 'plugins', 'installed_plugins.json')), 'utf8')).plugins; }
    catch { return false; }
  };
  const agentsMd = p.join(home, '.codex', 'AGENTS.md');
  const roaming = homeOpt ? p.join(home, 'AppData', 'Roaming') : (env.APPDATA ?? p.join(home, 'AppData', 'Roaming'));
  const startMenu = p.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const apps = p.join(home, 'Applications');
  const desktops = p.join(home, '.local', 'share', 'applications');
  const launcherApp = (a: { app: string; name: string }) =>
    isWin
      ? p.join(startMenu, `${a.name} (DoAnything).lnk`)
      : platform === 'darwin'
        ? p.join(apps, `${a.name} (DoAnything).app`)
        : p.join(desktops, `doanything-${a.app}.desktop`);

  const dirs = chromiumBrowserDirs(home, platform, env, homeOpt);
  const bins = chromiumBrowserBins(home, platform, env, homeOpt);
  const chromeDirs = dirs.chrome.filter((d) => fs.existsSync(fsPath(d)));
  const edgeDirs = dirs.edge.filter((d) => fs.existsSync(fsPath(d)));
  const braveDirs = dirs.brave.filter((d) => fs.existsSync(fsPath(d)));
  const chromeFound = chromeDirs.length > 0 || (isWin && bins.chrome.some((b) => fs.existsSync(fsPath(b))));
  const edgeFound = edgeDirs.length > 0 || (isWin && bins.edge.some((b) => fs.existsSync(fsPath(b))));
  const braveFound = braveDirs.length > 0 || (isWin && bins.brave.some((b) => fs.existsSync(fsPath(b))));
  // macOS Brave reads Chrome's manifest folder (store.ts braveSharedChromeDir): it gets Chrome's manifest there,
  // and the shared `host` launcher tells Brave from Chrome by its parent process.
  const braveShared = braveFound ? braveSharedChromeDir(home, platform) : undefined;
  const sharedExtra = braveShared && !chromeDirs.includes(braveShared) ? [braveShared] : [];
  const nmDirs = [...chromeDirs, ...sharedExtra, ...(opts.userDataDir ? [opts.userDataDir] : [])].map((d) => p.join(d, 'NativeMessagingHosts'));
  const edgeNmDirs = edgeDirs.map((d) => p.join(d, 'NativeMessagingHosts'));
  // Linux Brave reads these; macOS Brave does not today (written so a Brave that does finds host-brave).
  const braveNmDirs = braveDirs.map((d) => p.join(d, 'NativeMessagingHosts'));
  const geckoNm = geckoManifestDir(home, platform);
  const manifestPath = (d: string) => p.join(d, `${HOST_NAME}.json`);
  const winManifests = {
    chrome: p.join(manifestsDir, `${HOST_NAME}.chrome.json`),
    edge: p.join(manifestsDir, `${HOST_NAME}.edge.json`),
    brave: p.join(manifestsDir, `${HOST_NAME}.brave.json`),
    gecko: p.join(manifestsDir, `${HOST_NAME}.gecko.json`),
  };

  // DOANYTHING_APPS=zen,firefox fakes app detection (tests); otherwise real install paths or PATH.
  const fake = env.DOANYTHING_APPS?.split(',');
  const isFake = (pick: (a: (typeof APPS)[App]) => string, v: string) =>
    (Object.keys(APPS) as App[]).some((a) => fake!.includes(a) && pick(APPS[a]) === v);
  const geckoEnv = homeOpt ? { ...env, APPDATA: roaming } : env;
  const geckoApps = installed({
    home,
    platform,
    env: geckoEnv,
    exists: fake ? (fp) => isFake((a) => a.mac.app, fp) : (fp) => fs.existsSync(fsPath(fp)),
    onPath: fake
      ? (b) => (isFake((a) => a.linux.bin, b) || isFake((a) => a.win.pathBin ?? '', b) ? b : undefined)
      : (b) => onPath(b, { platform }),
  });

  const chromeApp = fake ? fake.includes('chrome') : isWin ? bins.chrome.some((b) => fs.existsSync(fsPath(b))) : !!chromeBin(platform);

  const registry = opts.registry ?? (isWin && (homeOpt || env.DOANYTHING_NO_REGISTRY === '1') ? createMemoryRegistry() : winreg);
  const log = opts.log ?? ((m: string) => console.log(m));
  const createShortcut = opts.createShortcut ?? defaultCreateShortcut;

  return {
    platform, isWin, p, env, home, homeOpt, daTs, daBin, daFile, daCmd, hostCmd, skillSrc, dataDir, binDir, manifestsDir,
    launcher, edgeLauncher, braveLauncher, geckoLauncher, daLink, daCmdShim, daSh, claudeSkill, agentsSkill, claudePlugin, agentsMd, roaming, startMenu, apps, desktops,
    launcherApp, chromeDirs, edgeDirs, chromeFound, edgeFound, braveFound, braveShared, nmDirs, edgeNmDirs, braveNmDirs, geckoNm, manifestPath,
    winManifests, geckoApps, chromeApp, registry, log,
    createShortcut, userDataDir: opts.userDataDir, allowUnsigned: !!opts.allowUnsigned,
  };
}

export function install(opts: InstallOptions): void {
  const c = resolveCtx(opts);
  // These land inside a double-quoted shell/.desktop/AppleScript string, or a .cmd line where % expands,
  // so refuse anything that could break out of it. (Windows paths cannot hold a double quote.)
  const unsafe = c.isWin ? /["%\n\r]/ : /["$`\\\n\r]/;
  for (const [what, v] of [...c.daCmd.map((a) => ['da', a] as const), ['data dir', c.dataDir] as const])
    if (unsafe.test(v)) throw new Error(`the ${what} path contains one of ${c.isWin ? '" %' : '" $ ` \\'} or a newline; refusing to write it into a launcher: ${JSON.stringify(v)}`);
  const baseVars: [string, string][] = c.homeOpt ? [['DOANYTHING_HOME', c.dataDir]] : [];
  const writeLauncher = (dest: string, extraVars: [string, string][] = []) => {
    const vars = [...baseVars, ...extraVars];
    const body = c.isWin ? cmdLauncher(c.hostCmd, vars) : shLauncher(c.hostCmd, vars);
    fs.writeFileSync(fsPath(dest), body);
    chmodIfPosix(fsPath(dest), 0o755, c.platform);
  };

  // A click starts the app with remote control on, Chrome without its debugging bar (da start works whether it runs or not).
  const makeLauncher = (a: { app: string; name: string }) => {
    const out = c.launcherApp(a);
    const cmd = `${quoted(c.daCmd)} start ${a.app}`;
    if (c.isWin) {
      fs.mkdirSync(fsPath(c.startMenu), { recursive: true });
      const r = c.createShortcut(c.daCmd[0]!, `${quoted(c.daCmd.slice(1))} start ${a.app}`.trim(), out);
      c.log(r.ok ? `launcher: ${out}` : `warning: shortcut creation failed, no launcher for ${a.name}: ${r.err ?? ''}`);
      return;
    }
    if (c.platform !== 'darwin') {
      fs.mkdirSync(fsPath(c.desktops), { recursive: true });
      fs.writeFileSync(fsPath(out), `[Desktop Entry]\nType=Application\nName=${a.name} (DoAnything)\nExec=${cmd}\nTerminal=false\n`);
      return c.log(`launcher: ${out}`);
    }
    const q = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;
    const script = `try\ndo shell script ${q(`${cmd} 2>&1`)}\non error msg\ndisplay alert "DoAnything" message msg\nend try`;
    fs.mkdirSync(fsPath(c.apps), { recursive: true });
    fs.rmSync(fsPath(out), { recursive: true, force: true });
    const r = spawnSync('osacompile', ['-e', script, '-o', out], { encoding: 'utf8' });
    if (r.status !== 0) return c.log(`warning: osacompile failed, no launcher for ${a.name}: ${r.stderr?.trim() ?? ''}`);
    if (a === CHROME) {
      try { copyChromeIcon(fsPath(out)); } catch (e) { c.log(`warning: ${a.name}'s launcher keeps the default icon: ${errMsg(e)}`); }
    }
    c.log(`launcher: ${out}`);
  };

  const writeManifest = (file: string, m: object) => {
    fs.mkdirSync(fsPath(c.p.dirname(file)), { recursive: true });
    fs.writeFileSync(fsPath(file), JSON.stringify(m, null, 2) + '\n');
    c.log(`native host manifest: ${file}`);
  };

  const installGecko = () => {
    // Windows: with one Gecko app the host knows it without the slow PowerShell parent walk (store.ts hostApp).
    // Rerun the installer after adding a second Gecko app (it also writes that app's user.js and shortcut).
    const hint: [string, string][] = c.isWin && c.geckoApps.length === 1 ? [['DOANYTHING_GECKO_APP', c.geckoApps[0]!.app]] : [];
    writeLauncher(c.geckoLauncher, [['DOANYTHING_BROWSER', 'gecko'], ...hint]);
    const m = {
      name: HOST_NAME,
      description: 'DoAnything native host',
      path: c.geckoLauncher,
      type: 'stdio',
      allowed_extensions: [FIREFOX_EXTENSION_ID],
    };
    if (c.isWin) {
      writeManifest(c.winManifests.gecko, m);
      c.registry.write(MOZILLA_REG_KEY, c.winManifests.gecko);
    } else {
      writeManifest(c.manifestPath(c.geckoNm), m);
    }
    for (const a of c.geckoApps) {
      const prof = defaultProfile(fsPath(a.profileRoot));
      if (!prof) { c.log(`${a.name}: no default profile under ${a.profileRoot}; skipped user.js`); continue; }
      writeUserJs(prof, userPrefs({ allowUnsigned: c.allowUnsigned && a.app === 'zen' }));
      c.log(`${a.name}: user.js in ${prof}`);
    }
    for (const a of c.geckoApps) makeLauncher(a);
  };

  fs.mkdirSync(fsPath(c.dataDir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(fsPath(c.binDir), { recursive: true, mode: 0o700 });
  for (const d of [c.dataDir, c.binDir]) chmodIfPosix(fsPath(d), 0o700, c.platform);
  // The real OS decides (the win32 tests on macOS simulate paths only).
  assertPrivateHome(fsPath(c.dataDir));

  writeLauncher(c.launcher, c.braveShared ? [['DOANYTHING_BROWSER', 'chrome-or-brave']] : []);
  if (c.geckoApps.length) installGecko();
  if (c.chromeApp) makeLauncher(CHROME);

  const chromeManifest = {
    name: HOST_NAME,
    description: 'DoAnything native host',
    path: c.launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };

  if (c.isWin) {
    fs.mkdirSync(fsPath(c.manifestsDir), { recursive: true });
    if (c.chromeFound || c.userDataDir) {
      writeManifest(c.winManifests.chrome, chromeManifest);
      c.registry.write(CHROME_REG_KEY, c.winManifests.chrome);
    }
    if (c.edgeFound) {
      writeLauncher(c.edgeLauncher, [['DOANYTHING_BROWSER', 'edge']]);
      writeManifest(c.winManifests.edge, { ...chromeManifest, path: c.edgeLauncher });
      c.registry.write(EDGE_REG_KEY, c.winManifests.edge);
    }
    if (c.braveFound) {
      writeLauncher(c.braveLauncher, [['DOANYTHING_BROWSER', 'brave']]);
      writeManifest(c.winManifests.brave, { ...chromeManifest, path: c.braveLauncher });
      // Brave reads the Chromium key (winreg.ts); its own key is written for a future Brave that reads it.
      c.registry.write(BRAVE_REG_KEY, c.winManifests.brave);
      c.registry.write(BRAVE_OWN_REG_KEY, c.winManifests.brave);
    }
    if (!c.chromeFound && !c.edgeFound && !c.braveFound && !c.userDataDir) {
      c.log('warning: no Chrome/Edge/Brave/Chromium user data dir found; pass --user-data-dir <dir>');
    }
  } else {
    for (const d of c.nmDirs) writeManifest(c.manifestPath(d), chromeManifest);
    if (c.edgeNmDirs.length) {
      writeLauncher(c.edgeLauncher, [['DOANYTHING_BROWSER', 'edge']]);
      const edgeManifest = { ...chromeManifest, path: c.edgeLauncher };
      for (const d of c.edgeNmDirs) writeManifest(c.manifestPath(d), edgeManifest);
    }
    if (c.braveNmDirs.length) {
      writeLauncher(c.braveLauncher, [['DOANYTHING_BROWSER', 'brave']]);
      const braveManifest = { ...chromeManifest, path: c.braveLauncher };
      for (const d of c.braveNmDirs) writeManifest(c.manifestPath(d), braveManifest);
    }
    if (!c.nmDirs.length && !c.edgeNmDirs.length && !c.braveNmDirs.length) {
      c.log('warning: no Chrome/Chromium user data dir found; pass --user-data-dir <dir>');
    }
  }

  if (c.isWin) {
    const isOurs = (file: string, marker: string) => {
      const text = fs.readFileSync(fsPath(file), 'utf8');
      return text.includes(marker) || text.includes(c.daTs) || text.includes(c.daTs.replace(/\\/g, '/')); // no marker: written by an old install, always .ts
    };
    if (fs.existsSync(fsPath(c.daCmdShim)) && !isOurs(c.daCmdShim, CMD_SHIM_MARKER)) {
      throw new Error(`${c.daCmdShim} exists and does not belong to DoAnything; refusing to overwrite`);
    }
    if (fs.existsSync(fsPath(c.daSh)) && !isOurs(c.daSh, SH_SHIM_MARKER)) {
      throw new Error(`${c.daSh} exists and does not belong to DoAnything; refusing to overwrite`);
    }
    fs.writeFileSync(fsPath(c.daCmdShim), `@echo off\r\n${CMD_SHIM_MARKER}\r\n${quoted(c.daCmd)} %*\r\n`);
    // For Git Bash: $ and backticks are legal in Windows paths, so the paths are single-quoted.
    fs.writeFileSync(fsPath(c.daSh), `#!/bin/sh\n${SH_SHIM_MARKER}\nexec ${c.daCmd.map((a) => shQuote(a.replace(/\\/g, '/'))).join(' ')} "$@"\n`);
    c.log(`da: ${c.daCmdShim} -> ${c.daFile}`);
    const rawPath = c.env.PATH ?? c.env.Path ?? '';
    const onUserPath = rawPath.split(';').some((d) => d.trim().toLowerCase() === c.binDir.toLowerCase());
    if (!onUserPath) c.log(`warning: ${c.binDir} is not on PATH; add it to your User PATH`);
  } else {
    chmodIfPosix(fsPath(c.daFile), 0o755, c.platform);
    const st = lstat(fsPath(c.daLink));
    if (st && !st.isSymbolicLink()) throw new Error(`${c.daLink} exists and is not a symlink; refusing to overwrite`);
    fs.mkdirSync(fsPath(c.p.dirname(c.daLink)), { recursive: true });
    if (st) fs.unlinkSync(fsPath(c.daLink));
    fs.symlinkSync(c.daFile, fsPath(c.daLink));
    c.log(`da: ${c.daLink} -> ${c.daFile}`);
    if (!(c.env.PATH ?? '').split(':').includes(c.p.dirname(c.daLink))) {
      c.log(`warning: ${c.p.dirname(c.daLink)} is not on PATH; add it to your shell profile`);
    }
  }

  const plugin = c.claudePlugin();
  if (plugin) fs.rmSync(fsPath(c.claudeSkill), { recursive: true, force: true });
  for (const d of plugin ? [c.agentsSkill] : [c.claudeSkill, c.agentsSkill]) {
    fs.mkdirSync(fsPath(d), { recursive: true });
    fs.copyFileSync(c.skillSrc, fsPath(c.p.join(d, 'SKILL.md')));
    c.log(`skill: ${c.p.join(d, 'SKILL.md')}`);
  }
  if (plugin) c.log('skill: Claude Code gets it from the doanything plugin');
  dropAgentsBlock(c.agentsMd);
}

function dropAgentsBlock(agentsMd: string) {
  const f = fsPath(agentsMd);
  if (!fs.existsSync(f)) return;
  const cur = fs.readFileSync(f, 'utf8');
  if (!blockRe.test(cur)) return;
  const rest = cur.replace(blockRe, '').trimEnd();
  // Only our block was there, so the file was ours too.
  if (rest) fs.writeFileSync(f, rest + '\n');
  else fs.rmSync(f);
}

export function remove(opts: InstallOptions): void {
  const c = resolveCtx(opts);
  fs.rmSync(fsPath(c.launcher), { force: true });
  fs.rmSync(fsPath(c.edgeLauncher), { force: true });
  fs.rmSync(fsPath(c.braveLauncher), { force: true });
  fs.rmSync(fsPath(c.geckoLauncher), { force: true });

  if (c.isWin) {
    fs.rmSync(fsPath(c.winManifests.chrome), { force: true });
    fs.rmSync(fsPath(c.winManifests.edge), { force: true });
    fs.rmSync(fsPath(c.winManifests.brave), { force: true });
    fs.rmSync(fsPath(c.winManifests.gecko), { force: true });
    c.registry.remove(CHROME_REG_KEY);
    c.registry.remove(EDGE_REG_KEY);
    c.registry.remove(BRAVE_REG_KEY);
    c.registry.remove(BRAVE_OWN_REG_KEY);
    c.registry.remove(MOZILLA_REG_KEY);
  } else {
    fs.rmSync(fsPath(c.manifestPath(c.geckoNm)), { force: true });
    for (const d of [...c.nmDirs, ...c.edgeNmDirs, ...c.braveNmDirs]) fs.rmSync(fsPath(c.manifestPath(d)), { force: true });
  }

  fs.rmSync(fsPath(c.launcherApp(CHROME)), { recursive: true, force: true });
  // Every known app, not only the ones still installed: an app removed since install leaves its launcher and user.js.
  for (const [app, a] of Object.entries(APPS) as [App, (typeof APPS)[App]][]) {
    fs.rmSync(fsPath(c.launcherApp({ app, name: a.name })), { recursive: true, force: true });
    const root = c.isWin
      ? c.p.join(c.roaming, a.win.root)
      : c.p.join(c.home, c.platform === 'darwin' ? a.mac.root : a.linux.root);
    const prof = defaultProfile(fsPath(root));
    if (prof) removeUserJs(prof);
  }

  if (c.isWin) {
    // Either kind of install, whichever runs the uninstall.
    const ours = [c.daTs, c.daBin].flatMap((f) => [f, f.replace(/\\/g, '/')]);
    for (const f of [c.daCmdShim, c.daSh].map(fsPath)) {
      if (!fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, 'utf8');
      if (ours.some((o) => text.includes(o))) fs.rmSync(f, { force: true });
    }
  } else {
    const st = lstat(fsPath(c.daLink));
    if (st?.isSymbolicLink() && [c.daTs, c.daBin].includes(fs.readlinkSync(fsPath(c.daLink)))) fs.unlinkSync(fsPath(c.daLink));
  }

  for (const d of [c.claudeSkill, c.agentsSkill]) fs.rmSync(fsPath(d), { recursive: true, force: true });
  dropAgentsBlock(c.agentsMd);
  c.log(`uninstalled (${c.dataDir} is kept; scripts live in the browser extension, remove it there)`);
}

function runCli(): void {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return path.resolve(v);
  };
  const uninstall = argv.includes('--uninstall');
  const allowUnsigned = argv.includes('--allow-unsigned');
  const homeOpt = opt('--home');
  const opts: InstallOptions = {
    home: homeOpt ?? os.homedir(),
    homeOpt: !!homeOpt,
    userDataDir: opt('--user-data-dir'),
    allowUnsigned,
  };
  uninstall ? remove(opts) : install(opts);
}

const isMain = compiled || (() => { // compiled: bin.ts loads this file only for __install
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(import.meta.filename);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  try {
    runCli();
  } catch (e) {
    console.error(`install: ${errMsg(e)}`);
    process.exit(1);
  }
}
