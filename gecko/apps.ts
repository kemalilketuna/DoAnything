import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type App = 'zen' | 'firefox' | 'firefox-developer-edition' | 'nightly';
export type WinBase = 'ProgramFiles' | 'ProgramFiles(x86)' | 'LOCALAPPDATA';
export interface AppInfo {
  name: string;
  mac: { app: string; bin: string; root: string }; // root is relative to HOME
  linux: { bin: string; root: string }; // root is relative to HOME
  win: { bins: { base: WinBase; rel: string }[]; pathBin?: string; root: string }; // root is relative to APPDATA
  port: number; // Windows only: default DevTools server port (no Unix socket there), one per app so they can run side by side
}

const FF_MAC_ROOT = 'Library/Application Support/Firefox';
const FF_LINUX_ROOT = '.mozilla/firefox';
const FF_WIN_ROOT = 'Mozilla\\Firefox';

export const APPS: Record<App, AppInfo> = {
  zen: {
    name: 'Zen',
    mac: { app: '/Applications/Zen.app', bin: 'Contents/MacOS/zen', root: 'Library/Application Support/zen' },
    linux: { bin: 'zen', root: '.zen' },
    win: {
      bins: [
        { base: 'ProgramFiles', rel: 'Zen Browser\\zen.exe' },
        { base: 'LOCALAPPDATA', rel: 'Zen Browser\\zen.exe' },
        { base: 'ProgramFiles', rel: 'Zen\\zen.exe' },
      ],
      pathBin: 'zen.exe',
      root: 'zen',
    },
    port: 9333,
  },
  firefox: {
    name: 'Firefox',
    mac: { app: '/Applications/Firefox.app', bin: 'Contents/MacOS/firefox', root: FF_MAC_ROOT },
    linux: { bin: 'firefox', root: FF_LINUX_ROOT },
    win: {
      bins: [
        { base: 'ProgramFiles', rel: 'Mozilla Firefox\\firefox.exe' },
        { base: 'ProgramFiles(x86)', rel: 'Mozilla Firefox\\firefox.exe' },
        { base: 'LOCALAPPDATA', rel: 'Mozilla Firefox\\firefox.exe' },
      ],
      pathBin: 'firefox.exe',
      root: FF_WIN_ROOT,
    },
    port: 9334,
  },
  'firefox-developer-edition': {
    name: 'Firefox Developer Edition',
    mac: { app: '/Applications/Firefox Developer Edition.app', bin: 'Contents/MacOS/firefox', root: FF_MAC_ROOT },
    linux: { bin: 'firefox-developer-edition', root: FF_LINUX_ROOT },
    win: {
      bins: [
        { base: 'ProgramFiles', rel: 'Firefox Developer Edition\\firefox.exe' },
        { base: 'LOCALAPPDATA', rel: 'Firefox Developer Edition\\firefox.exe' },
      ],
      root: FF_WIN_ROOT,
    },
    port: 9335,
  },
  nightly: {
    name: 'Firefox Nightly',
    mac: { app: '/Applications/Firefox Nightly.app', bin: 'Contents/MacOS/firefox', root: FF_MAC_ROOT },
    linux: { bin: 'firefox-nightly', root: FF_LINUX_ROOT },
    win: {
      bins: [
        { base: 'ProgramFiles', rel: 'Firefox Nightly\\firefox.exe' },
        { base: 'LOCALAPPDATA', rel: 'Firefox Nightly\\firefox.exe' },
      ],
      root: FF_WIN_ROOT,
    },
    port: 9336,
  },
};

export interface Env {
  home: string;
  platform: NodeJS.Platform;
  exists: (p: string) => boolean;
  onPath: (bin: string) => string | undefined;
  env?: NodeJS.ProcessEnv;
}

export interface PathEnv {
  path?: string;
  pathext?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
}

export function onPath(bin: string, opts: PathEnv = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const delim = isWin ? ';' : ':';
  const rawPath = opts.path ?? (isWin ? (process.env.PATH ?? process.env.Path ?? '') : (process.env.PATH ?? ''));
  const dirs = rawPath.split(delim).filter(Boolean);
  if (!isWin) return dirs.map((d) => p.join(d, bin)).find((cand) => exists(cand));
  const exts = (opts.pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = exts.some((e) => bin.toLowerCase().endsWith(e.toLowerCase()));
  const names = hasExt ? [bin] : [...new Set(exts.flatMap((e) => [bin + e.toLowerCase(), bin + e]))];
  for (const d of dirs) {
    for (const name of names) {
      const cand = p.join(d, name);
      if (exists(cand)) return cand;
    }
  }
  return undefined;
}

const defaultEnv = (): Env => ({ home: os.homedir(), platform: process.platform, exists: fs.existsSync, onPath, env: process.env });

export interface Found { app: App; name: string; bin: string; profileRoot: string; port: number }

export function installed(env: Env = defaultEnv()): Found[] {
  const out: Found[] = [];
  for (const [app, a] of Object.entries(APPS) as [App, AppInfo][]) {
    if (env.platform === 'win32') {
      const p = path.win32;
      const vars = env.env;
      const roots: Record<WinBase, string> = {
        ProgramFiles: vars?.ProgramFiles ?? 'C:\\Program Files',
        'ProgramFiles(x86)': vars?.['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
        LOCALAPPDATA: vars?.LOCALAPPDATA ?? p.join(env.home, 'AppData', 'Local'),
      };
      const bin =
        a.win.bins.map((b) => p.join(roots[b.base], b.rel)).find((cand) => env.exists(cand)) ??
        (a.win.pathBin ? env.onPath(a.win.pathBin) : undefined);
      const roaming = vars?.APPDATA ?? p.join(env.home, 'AppData', 'Roaming');
      if (bin) out.push({ app, name: a.name, bin, profileRoot: p.join(roaming, a.win.root), port: a.port });
    } else {
      const p = path.posix;
      const mac = env.platform === 'darwin';
      const bin = mac ? (env.exists(a.mac.app) ? p.join(a.mac.app, a.mac.bin) : undefined) : env.onPath(a.linux.bin);
      if (bin) out.push({ app, name: a.name, bin, profileRoot: p.join(env.home, mac ? a.mac.root : a.linux.root), port: a.port });
    }
  }
  return out;
}
