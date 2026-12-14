import { execFileSync } from 'node:child_process';
import { HOST_NAME } from '../shared/constants.ts';
import { REG_EXE } from '../shared/winexe.ts';

export const CHROME_REG_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
export const EDGE_REG_KEY = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`;
export const MOZILLA_REG_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
// Brave on Windows does not read a Brave-named key: it is a Chromium-branded build, and Chromium's
// chrome/browser/extensions/api/messaging/launch_context_win.cc looks up SOFTWARE\Chromium\NativeMessagingHosts first
// (BUILDFLAG(CHROMIUM_BRANDING)), then SOFTWARE\Google\Chrome\NativeMessagingHosts. Google Chrome reads only the
// latter, so the Chromium key is the one place a Brave-only host can be registered. (A Chromium build installed
// next to Brave reads it too.)
export const BRAVE_REG_KEY = `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`;
// Brave's own key: not read by Brave today; written too so a future Brave that reads it finds the same host.
export const BRAVE_OWN_REG_KEY = `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`;

export interface Registry {
  read(key: string): string | undefined;
  write(key: string, value: string): void;
  remove(key: string): void;
}

export type RegExec = (args: string[]) => string;

const defaultExec: RegExec = (args) =>
  execFileSync(REG_EXE, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

// Parses `reg.exe query <key> /ve` stdout across Windows locales.
// Example line: "    (Default)    REG_SZ    C:\Users\My User\.doanything\manifests\com.doanything.host.chrome.json"
// The value name "(Default)" is localized (e.g. "(Standard)", "(par défaut)", "(Varsayılan)", "(既定)"),
// while the type token REG_SZ / REG_EXPAND_SZ is always ASCII.
export function parseRegQuery(stdout: string): string | undefined {
  for (const raw of stdout.split(/\r?\n/)) {
    const m = /^\s+\S.*?\s+REG_(?:EXPAND_)?SZ\s+(.+)$/.exec(raw);
    if (m) {
      const v = m[1]!.trimEnd();
      return v || undefined;
    }
  }
  return undefined;
}

export function createRegExeRegistry(exec: RegExec = defaultExec): Registry {
  const read = (key: string): string | undefined => {
    try {
      return parseRegQuery(exec(['query', key, '/ve']));
    } catch {
      return undefined;
    }
  };
  const write = (key: string, value: string): void => {
    exec(['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f']);
  };
  const remove = (key: string): void => {
    try {
      exec(['delete', key, '/f']);
    } catch (e) {
      // `reg delete` exits 1 when the key does not exist (with a localized message).
      if (read(key) !== undefined) throw e;
    }
  };
  return { read, write, remove };
}

export function createMemoryRegistry(initial: Record<string, string> = {}): Registry & { dump(): Record<string, string> } {
  const map = new Map<string, { key: string; value: string }>();
  for (const [k, v] of Object.entries(initial)) map.set(k.toLowerCase(), { key: k, value: v });
  return {
    read: (key) => map.get(key.toLowerCase())?.value,
    write: (key, value) => void map.set(key.toLowerCase(), { key, value }),
    remove: (key) => void map.delete(key.toLowerCase()),
    dump: () => Object.fromEntries([...map.values()].map(({ key, value }) => [key, value])),
  };
}

export const winreg: Registry = createRegExeRegistry();
