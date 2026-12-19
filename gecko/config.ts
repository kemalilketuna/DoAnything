import fs from 'node:fs';
import path from 'node:path';
import { homeDir, writePrivate } from '../shared/home.ts';
import { APPS, type App } from './apps.ts';

export interface AppConfig { bin: string; profileRoot: string; port?: number } // port: Windows only (TCP); elsewhere the socket path is derived
export type GeckoConfig = Partial<Record<App, AppConfig>>;

export const configPath = () => path.join(homeDir(), 'gecko.json');

export function readConfig(): GeckoConfig {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}

// Temp file then rename, so a crash mid-write never leaves a half file that reads back as {} (all ports lost).
export const writeConfig = (cfg: GeckoConfig): void => writePrivate(configPath(), JSON.stringify(cfg, null, 2) + '\n');

export const portFor = (app: App, cfg: GeckoConfig = readConfig()) => cfg[app]?.port ?? APPS[app].port;

// Longest Unix socket path that fits sockaddr_un on macOS (104 with the NUL) and Linux (108).
const SOCK_MAX = 100;
// <dataDir>/gecko-<app>.sock: the data dir is 0700, which is what protects the socket file (Firefox creates it 0666).
export function sockPath(app: App): string {
  const p = path.join(homeDir(), `gecko-${app}.sock`);
  if (Buffer.byteLength(p) > SOCK_MAX) throw new Error(`the socket path ${p} is longer than ${SOCK_MAX} bytes; point DOANYTHING_HOME at a shorter folder`);
  return p;
}
// Where the DevTools server of an app listens: a Unix socket path, or on Windows (no Unix socket) a TCP port on 127.0.0.1.
export const targetFor = (app: App, cfg: GeckoConfig = readConfig(), platform: NodeJS.Platform = process.platform): string | number =>
  platform === 'win32' ? portFor(app, cfg) : sockPath(app);
