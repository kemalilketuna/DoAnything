import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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

// Error message, or undefined when every holder of `where` is ours and is the browser: a pid we spawned or found running,
// or a process named like its binary (lsof truncates the command name, so it is a prefix match).
// Windows has no uid: winListeners marks your own processes u0 and everyone else's u1, so "you" is 0 there.
function holders(out: string, where: string, name: string, bin: string, pids: number[], me: number | null, fix: string): string | undefined {
  const ls = parseLsof(out);
  if (!ls.length) return `cannot tell which process holds ${where}; ${fix}`;
  // A name proves nothing, so every holder must also belong to us (skipped where there is no uid).
  const alien = me === null ? undefined : ls.find((l) => l.uid !== me);
  if (alien) return `${where} is held by uid ${alien.uid ?? 'unknown'} (pid ${alien.pid}), not you (uid ${me}); ${fix}`;
  const base = path.basename(bin);
  const other = ls.find((l) => !pids.includes(l.pid) && !nameMatches(l.command, base));
  if (other) return `${where} is held by "${other.command}" (pid ${other.pid}), not ${name}; ${fix}`;
}

const myUid = () => process.getuid?.() ?? (process.platform === 'win32' ? 0 : null);

// A TCP port (Windows): the holder must also listen on loopback only.
export function checkListener(out: string, port: number, name: string, bin: string, pids: number[], me: number | null = myUid()): string | undefined {
  const e = holders(out, `port ${port}`, name, bin, pids, me, 'free the port or pick another (da start --port <n>)');
  if (e) return e;
  const wide = parseLsof(out).flatMap((l) => l.addrs).find((a) => !loopback(a));
  if (wide) return `${name} listens on ${wide}, not loopback only; quit it and run "da start --restart"`;
}

export interface SockInfo { isSocket: boolean; uid: number; dirUid: number; dirMode: number }

// A Unix socket (everywhere but Windows). Firefox creates the file 0666, so what keeps others out is the folder: it must be
// ours and 0700. `out` is lsof of the socket file; '' means lsof could not say, and the folder check alone then stands.
export function checkSocket(sock: string, info: SockInfo | undefined, out: string, name: string, bin: string, pids: number[], me: number | null = myUid()): string | undefined {
  const dir = path.dirname(sock);
  if (!info) return `no DevTools socket at ${sock}; run "da start"`;
  if (!info.isSocket) return `${sock} is not a socket; remove it and run "da start"`;
  if (me !== null && (info.uid !== me || info.dirUid !== me)) return `${sock} or its folder belongs to another user (uid ${info.uid}/${info.dirUid}, you are ${me})`;
  if (info.dirMode & 0o077) return `${dir} is accessible to other users (mode ${(info.dirMode & 0o777).toString(8)}); run: chmod 700 ${dir}`;
  return out ? holders(out, `socket ${sock}`, name, bin, pids, me, 'quit it and run "da start --restart"') : undefined;
}

export function statSock(sock: string): SockInfo | undefined {
  try {
    const s = fs.lstatSync(sock), d = fs.statSync(path.dirname(sock));
    return { isSocket: s.isSocket(), uid: s.uid, dirUid: d.uid, dirMode: d.mode };
  } catch { return undefined; }
}

// lsof of the processes holding the socket file; '' when lsof is missing or finds none.
export function sockHolders(sock: string): string {
  try {
    return execFileSync('lsof', ['-nP', '-Fpcun', '--', sock], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return ''; }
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
