import fs from 'node:fs';
import path from 'node:path';
import { homeDir, writePrivate } from '../shared/home.ts';
import { APPS, type App } from './apps.ts';

export interface AppConfig { bin: string; profileRoot: string; port: number }
export type GeckoConfig = Partial<Record<App, AppConfig>>;

export const configPath = () => path.join(homeDir(), 'gecko.json');

export function readConfig(): GeckoConfig {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}

// Temp file then rename, so a crash mid-write never leaves a half file that reads back as {} (all ports lost).
export const writeConfig = (cfg: GeckoConfig): void => writePrivate(configPath(), JSON.stringify(cfg, null, 2) + '\n');

export const portFor = (app: App, cfg: GeckoConfig = readConfig()) => cfg[app]?.port ?? APPS[app].port;
