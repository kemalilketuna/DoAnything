import path from 'node:path';
import { dataDirIn } from '../shared/home.ts';

// Defined by host/compile.ts in the release's `da` binary; there the modules have no folder of their own on disk.
declare const DA_COMPILED: true | undefined;
export const compiled = typeof DA_COMPILED !== 'undefined';
// The folder with install.sh, skills/ and extension/: the binary is <root>/dist/da, this file <root>/host/layout.ts.
export const root = compiled ? path.resolve(process.execPath, '..', '..') : path.resolve(import.meta.dirname, '..');

export type LauncherName = 'host' | 'host-edge' | 'host-brave' | 'host-gecko';
// What `./install.sh` writes and `da doctor` checks: the native host launchers and Firefox's manifest folder.
export const launcherPath = (home: string, name: LauncherName, platform: NodeJS.Platform = process.platform) => {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(dataDirIn(home, platform), 'bin', platform === 'win32' ? `${name}.cmd` : name);
};
export const geckoManifestDir = (home: string, platform: NodeJS.Platform = process.platform) => {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return platform === 'darwin'
    ? p.join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')
    : p.join(home, '.mozilla', 'native-messaging-hosts');
};
// --home installs (useHomeLocal) ignore the real LOCALAPPDATA, so a test home never points at the user's own.
const winLocalAppData = (home: string, env: NodeJS.ProcessEnv | undefined, useHomeLocal: boolean) =>
  useHomeLocal ? path.win32.join(home, 'AppData', 'Local') : (env?.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'));
export function chromiumBrowserDirs(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env?: NodeJS.ProcessEnv,
  useHomeLocal = false,
): { chrome: string[]; edge: string[]; brave: string[] } {
  if (platform === 'win32') {
    const p = path.win32;
    const base = winLocalAppData(home, env, useHomeLocal);
    return {
      chrome: [
        p.join(base, 'Google', 'Chrome', 'User Data'),
        p.join(base, 'Google', 'ChromeForTesting', 'User Data'),
        p.join(base, 'Chromium', 'User Data'),
      ],
      edge: [p.join(base, 'Microsoft', 'Edge', 'User Data')],
      brave: [p.join(base, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    };
  }
  const p = path.posix;
  const mac = p.join(home, 'Library', 'Application Support');
  return {
    chrome: [
      p.join(mac, 'Google', 'Chrome'),
      p.join(mac, 'Google', 'ChromeForTesting'),
      p.join(mac, 'Chromium'),
      p.join(home, '.config', 'google-chrome'),
      p.join(home, '.config', 'chromium'),
    ],
    edge: [
      p.join(mac, 'Microsoft Edge'),
      p.join(home, '.config', 'microsoft-edge'),
    ],
    brave: [
      p.join(mac, 'BraveSoftware', 'Brave-Browser'),
      p.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
    ],
  };
}
// Brave on macOS reads Chrome's user manifest folder, not its own: brave-core's app/brave_main_delegate.cc points
// chrome::DIR_USER_NATIVE_MESSAGING at ~/Library/Application Support/Google/Chrome/NativeMessagingHosts. So there
// Brave shares Chrome's manifest and `host` launcher, which then tells the two apart by its parent process
// (DOANYTHING_BROWSER=chrome-or-brave). Linux Brave reads its own folder; Windows Brave a registry key (winreg.ts).
export const braveSharedChromeDir = (home: string, platform: NodeJS.Platform = process.platform) =>
  platform === 'darwin' ? path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome') : undefined;
export function chromiumBrowserBins(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env?: NodeJS.ProcessEnv,
  useHomeLocal = false,
): { chrome: string[]; edge: string[]; brave: string[] } {
  if (platform !== 'win32') return { chrome: [], edge: [], brave: [] };
  const p = path.win32;
  const local = winLocalAppData(home, env, useHomeLocal);
  const pf = useHomeLocal ? env?.ProgramFiles : (env?.ProgramFiles ?? 'C:\\Program Files');
  const pf86 = useHomeLocal ? env?.['ProgramFiles(x86)'] : (env?.['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)');
  const under = (roots: (string | undefined)[], rel: string) =>
    [...new Set(roots.filter((r): r is string => !!r))].map((r) => p.join(r, rel));
  return {
    chrome: under([pf, pf86, local], 'Google\\Chrome\\Application\\chrome.exe'),
    edge: under([pf86, pf, local], 'Microsoft\\Edge\\Application\\msedge.exe'),
    brave: under([pf, pf86, local], 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
  };
}
