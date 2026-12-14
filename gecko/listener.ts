import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { POWERSHELL_EXE } from '../shared/winexe.ts';

export interface Listener { pid: number; command: string; uid?: number; addrs: string[] }

// Parses `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpcun`: p<pid>, c<command>, u<uid>, n<addr:port> lines, one p-group per process.
export function parseLsof(out: string): Listener[] {
  const r: Listener[] = [];
  for (const l of out.split('\n')) {
    if (l[0] === 'p') r.push({ pid: Number(l.slice(1)), command: '', addrs: [] });
    else if (l[0] === 'c' && r.length) r[r.length - 1]!.command = l.slice(1);
    else if (l[0] === 'u' && r.length) r[r.length - 1]!.uid = Number(l.slice(1));
    else if (l[0] === 'n' && r.length) r[r.length - 1]!.addrs.push(l.slice(1));
  }
  return r;
}

// lsof cuts COMMAND to 9 chars by default (+c 9), so a name is a prefix of base and at least min(base, 9) long.
const nameMatches = (cmd: string, base: string) => cmd === base.slice(0, cmd.length) && cmd.length >= Math.min(base.length, 9);

const loopback = (a: string) => /^(127\.0\.0\.1|\[::1\]|localhost):\d+$/.test(a);

// Returns an error message, or undefined when the port belongs to the expected browser on loopback only.
// ok: pids we spawned or found running for the browser binary; lsof truncates the command name, so it is a prefix match.
// Windows has no uid: winListeners marks your own processes u0 and everyone else's u1, so "you" is 0 there.
export function checkListener(out: string, port: number, name: string, bin: string, pids: number[], me: number | null = process.getuid?.() ?? (process.platform === 'win32' ? 0 : null)): string | undefined {
  const ls = parseLsof(out);
  const fix = 'free the port or pick another (da start --port <n>)';
  if (!ls.length) return `cannot tell which process listens on port ${port}; ${fix}`;
  // A name proves nothing, so every listener must also belong to us (skipped where there is no uid).
  const alien = me === null ? undefined : ls.find((l) => l.uid !== me);
  if (alien) return `port ${port} is held by uid ${alien.uid ?? 'unknown'} (pid ${alien.pid}), not you (uid ${me}); ${fix}`;
  const base = path.basename(bin);
  const other = ls.find((l) => !pids.includes(l.pid) && !nameMatches(l.command, base));
  if (other) return `port ${port} is held by "${other.command}" (pid ${other.pid}), not ${name}; ${fix}`;
  const wide = ls.flatMap((l) => l.addrs).find((a) => !loopback(a));
  if (wide) return `${name} listens on ${wide}, not loopback only; quit it and run "da start --restart"`;
}

// The same -F output from Get-NetTCPConnection; a process whose owner cannot be read (another user's) counts as not yours.
const winScript = (port: number) =>
  `$me="$env:USERDOMAIN\\$env:USERNAME";Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue|ForEach-Object{` +
  `$o=Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)";$w=if($o){Invoke-CimMethod -InputObject $o -MethodName GetOwner -ErrorAction SilentlyContinue};` +
  `$a=$_.LocalAddress;if($a -like '*:*'){$a="[$a]"};"p$($_.OwningProcess)";"c$($o.Name)";"u$(if($w -and "$($w.Domain)\\$($w.User)" -eq $me){0}else{1})";"n$($a):$($_.LocalPort)"}`;

export function lsofListeners(port: number): string {
  if (process.platform === 'win32') {
    try {
      return execFileSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', winScript(port)], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).replace(/\r/g, '');
    } catch (e) {
      throw new Error(`cannot run PowerShell to check who listens on port ${port} (${(e as Error).message.split('\n')[0]}); free the port or pick another (da start --port <n>)`);
    }
  }
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcun'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    if ((e as { status?: number }).status === 1) return ''; // lsof: nothing found
    throw new Error(`cannot run lsof to check who listens on port ${port} (${(e as Error).message.split('\n')[0]}); install lsof, or free the port or pick another (da start --port <n>)`);
  }
}
