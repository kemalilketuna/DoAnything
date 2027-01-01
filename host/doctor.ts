import path from 'node:path';
import { EXTENSION_ID, FIREFOX_EXTENSION_ID, HOST_NAME } from '../shared/constants.ts';
import { dataDirIn } from '../shared/home.ts';
import type { Found } from '../gecko/apps.ts';
import { browserOf } from './endpoint.ts';
import type { Browser } from './endpoint.ts';
import { braveSharedChromeDir, chromiumBrowserBins, chromiumBrowserDirs, geckoManifestDir, launcherPath, root } from './layout.ts';
import type { LauncherName } from './layout.ts';
import { BRAVE_REG_KEY, CHROME_REG_KEY, EDGE_REG_KEY, MOZILLA_REG_KEY } from './winreg.ts';

export interface Status { browser: string; version: string; userScriptsAvailable: boolean }
export interface Deps {
  home: string;
  platform: NodeJS.Platform;
  geckoApps: Found[];
  ports: Record<string, number>; // configured DevTools server port per app (Windows only)
  exists: (p: string) => boolean;
  read: (p: string) => string | undefined;
  profile: (root: string) => string | undefined;
  profiles: (b: Browser) => Promise<{ label: string; status?: Status }[]>; // the connected ones; status: the extension's status op, if it answers
  remote: (target: string | number) => Promise<boolean>; // the DevTools server answers: a socket path, or on Windows a port
  node?: string; // process.versions.node; undefined in the compiled `da`, which needs no Node
  daOnPath: boolean;
  repoVersion: string; // extension/package.json
  syncConfigured?: boolean; // undefined: not asked or no single connected browser
  regRead?: (key: string) => string | undefined;
  env?: NodeJS.ProcessEnv;
  homeOpt?: boolean;
}

export interface Report { lines: string[]; ok: boolean }

const grant = 'click "Grant permissions" in the DoAnything page';
const chromeGrant = 'turn on "Allow User Scripts" (chrome://extensions, DoAnything, Details)';
const edgeGrant = 'turn on "Allow User Scripts" (edge://extensions, DoAnything, Details)';
const braveGrant = 'turn on "Allow User Scripts" (brave://extensions, DoAnything, Details)';
const extPage: Partial<Record<Browser, string>> = { chrome: 'chrome://extensions', edge: 'edge://extensions', brave: 'brave://extensions' };
const atLeast = (v: string, min: number[]) => { const p = v.split('.').map(Number); for (let i = 0; i < 3; i++) if ((p[i] ?? 0) !== min[i]!) return (p[i] ?? 0) > min[i]!; return true; };
// Absolute, so the fix works from any directory and in a curl/irm install (~/.doanything/app) too.
const installSh = path.join(root, 'install.sh');
const installPs1 = path.join(root, 'install.ps1');

export async function doctor(d: Deps): Promise<Report> {
  const lines: string[] = [];
  let ok = true;
  const row = (who: string, pass: boolean, what: string, fix: string) => {
    if (!pass) ok = false;
    lines.push(pass ? `✓ ${who}: ${what}` : `✗ ${who}: ${what} FIX: ${fix}`);
  };
  const isWin = d.platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const installCmd = isWin ? `powershell -ExecutionPolicy Bypass -File "${installPs1}"` : installSh;
  const origin = `chrome-extension://${EXTENSION_ID}/`;

  // The launcher execs a node (or the compiled da) by absolute path; an upgraded or removed one leaves it dangling.
  const launcherOk = (lp: string) => {
    const text = d.read(lp);
    if (!text) return false;
    if (isWin) {
      const nonEmpty = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const last = nonEmpty[nonEmpty.length - 1] ?? '';
      const node = /^"([^"]+)"\s+"(?:[^"]*host\.ts|__host)"\s*$/.exec(last)?.[1];
      return !!node && d.exists(node);
    }
    const node = text.match(/^exec "([^"]+)"/m)?.[1];
    return !!node && d.exists(node);
  };
  const manifestFile = (file: string, name: LauncherName, key: string, id: string) => {
    const t = d.read(file);
    try {
      const m = JSON.parse(t!);
      return m.path === launcherPath(d.home, name, d.platform) && launcherOk(m.path) && (m[key] as string[]).includes(id);
    } catch {
      return false;
    }
  };
  const manifestDir = (dir: string, name: LauncherName, key: string, id: string) =>
    manifestFile(p.join(dir, `${HOST_NAME}.json`), name, key, id);
  const manifestReg = (regKey: string, name: LauncherName, key: string, id: string) => {
    const mf = d.regRead?.(regKey);
    return !!mf && manifestFile(mf, name, key, id);
  };

  const live = async (app: string, b: Browser, where: string) => {
    const up = await d.profiles(b);
    if (!up.length) row(app, false, 'host connected', where);
    for (const { label, status: s } of up) {
      const who = `${app}/${label}`;
      row(who, true, 'host connected', where);
      row(who, !!s, 'extension connected', where);
      if (!s) continue;
      const page = extPage[b];
      const reloadFix = page ? `${installCmd}, then reload the extension in ${page}` : `da start ${app} --install <xpi>`;
      const grantFix = b === 'chrome' ? chromeGrant : b === 'edge' ? edgeGrant : b === 'brave' ? braveGrant : grant;
      row(who, s.version === d.repoVersion, `extension version ${s.version}${s.version === d.repoVersion ? '' : ` (repo ${d.repoVersion})`}`, reloadFix);
      row(who, s.userScriptsAvailable, 'userScripts granted', grantFix);
    }
  };

  if (d.node !== undefined) row('node', atLeast(d.node, [22, 18, 0]), `v${d.node} (need >= 22.18)`, 'install a newer Node (https://nodejs.org)');
  row(
    'da',
    d.daOnPath,
    'on PATH',
    isWin
      ? `${installCmd}, or add ${p.join(dataDirIn(d.home, 'win32'), 'bin')} to your User PATH`
      : `${installSh}, or add the PATH line it prints to your shell profile`,
  );

  // The same dirs install.ts registers the host in (Chromium too), so a Chromium-only setup is checked, not skipped.
  const dirs = chromiumBrowserDirs(d.home, d.platform, d.env, d.homeOpt);
  const bins = chromiumBrowserBins(d.home, d.platform, d.env, d.homeOpt);
  const braveDirs = dirs.brave.filter(d.exists);
  const braveInstalled = braveDirs.length > 0 || (isWin && bins.brave.some(d.exists));
  // macOS Brave reads (and creates) Chrome's manifest folder, so with Brave there that folder alone is not Chrome.
  const shared = braveInstalled ? braveSharedChromeDir(d.home, d.platform) : undefined;
  const chromeDirs = dirs.chrome.filter((c) => d.exists(c) && (c !== shared || d.exists(p.join(c, 'Local State'))));
  const chromeInstalled = chromeDirs.length > 0 || (isWin && bins.chrome.some(d.exists));
  if (!chromeInstalled) lines.push('- chrome: not installed, skipped');
  else {
    row('chrome', true, 'installed', '');
    const okManifest = isWin
      ? manifestReg(CHROME_REG_KEY, 'host', 'allowed_origins', origin)
      : chromeDirs.some((c) => manifestDir(p.join(c, 'NativeMessagingHosts'), 'host', 'allowed_origins', origin));
    row('chrome', okManifest, 'native manifest', installCmd);
    await live('chrome', 'chrome', 'open Chrome with the DoAnything extension enabled');
  }

  const edgeDirs = dirs.edge.filter(d.exists);
  const edgeInstalled = edgeDirs.length > 0 || (isWin && bins.edge.some(d.exists));
  if (edgeInstalled) {
    row('edge', true, 'installed', '');
    const okManifest = isWin
      ? manifestReg(EDGE_REG_KEY, 'host-edge', 'allowed_origins', origin)
      : edgeDirs.some((e) => manifestDir(p.join(e, 'NativeMessagingHosts'), 'host-edge', 'allowed_origins', origin));
    row('edge', okManifest, 'native manifest', installCmd);
    await live('edge', 'edge', 'open Edge with the DoAnything extension enabled');
  } else if (isWin) {
    lines.push('- edge: not installed, skipped');
  }

  if (braveInstalled) {
    row('brave', true, 'installed', '');
    const okManifest = isWin
      ? manifestReg(BRAVE_REG_KEY, 'host-brave', 'allowed_origins', origin)
      : shared
        ? manifestDir(p.join(shared, 'NativeMessagingHosts'), 'host', 'allowed_origins', origin) &&
          /^export DOANYTHING_BROWSER=chrome-or-brave$/m.test(d.read(launcherPath(d.home, 'host', d.platform)) ?? '')
        : braveDirs.some((b) => manifestDir(p.join(b, 'NativeMessagingHosts'), 'host-brave', 'allowed_origins', origin));
    row('brave', okManifest, 'native manifest', installCmd);
    await live('brave', 'brave', 'open Brave with the DoAnything extension enabled');
  } else if (isWin) {
    lines.push('- brave: not installed, skipped');
  }

  if (!d.geckoApps.length) lines.push('- zen, firefox: not installed, skipped');
  const nm = geckoManifestDir(d.home, d.platform);
  for (const a of d.geckoApps) {
    row(a.app, true, 'installed', '');
    const okManifest = isWin
      ? manifestReg(MOZILLA_REG_KEY, 'host-gecko', 'allowed_extensions', FIREFOX_EXTENSION_ID)
      : manifestDir(nm, 'host-gecko', 'allowed_extensions', FIREFOX_EXTENSION_ID);
    row(a.app, okManifest, 'native manifest', installCmd);
    const prof = d.profile(a.profileRoot);
    row(a.app, !!prof && !!d.read(p.join(prof, 'user.js'))?.includes('// doanything:start'), 'user.js block', installCmd);
    if (a.app === 'zen') row(a.app, !!prof && !!d.read(p.join(prof, 'user.js'))?.includes('"xpinstall.signatures.required", false'), 'unsigned add-ons allowed', `${installCmd} --allow-unsigned`);
    row(a.app, await d.remote(isWin ? (d.ports[a.app] ?? a.port) : p.join(dataDirIn(d.home, d.platform), `gecko-${a.app}.sock`)), 'remote control', `da start ${a.app} --restart`);
    await live(a.app, browserOf(a.app), `da start ${a.app}`);
  }
  lines.push(`i sync: ${d.syncConfigured === undefined ? 'unknown (no single connected profile to ask; pass --profile)' : d.syncConfigured ? 'configured' : 'not configured (da sync setup <url>)'}`);
  return { lines, ok };
}
