import fs from 'node:fs';
import net from 'node:net';
import { createFrameDecoder, createLineDecoder, encodeFrame } from '../shared/framing.ts';
import { DEVTOOLS_OPS, EXTENSION_OPS, unknownOp } from '../shared/protocol.ts';
import type { ExtensionRequest, HostRequest, LocateResult, Push, ScriptFile } from '../shared/protocol.ts';
import { gmAbort, gmChunk, gmFetch } from './gmfetch.ts';
import { fitMessage, MAX_NATIVE_MESSAGE, withAssets } from './assets.ts';
import * as store from './store.ts';
import { lockedSync, syncConfigured } from './sync.ts';
import { errMsg } from '../shared/error.ts';

// stdout is reserved for native-messaging frames: log to stderr only.
const log = (...a: unknown[]) => console.error('[da-host]', ...a);
const timeoutMs = store.requestTimeoutMs();

const send = (msg: unknown) => process.stdout.write(encodeFrame(msg));

store.ensureDirs();
const KEY = store.hostKey(true)!;
// Once: on Windows a gecko host without DOANYTHING_GECKO_APP finds its app by a (slow) parent-process walk.
const APP = store.hostApp();
const BROWSER = store.browserOf(APP);
const SOCK = store.sockPath(BROWSER);

// Gecko only: devtools ops run over BiDi in this process; Chromium hosts never load the driver.
const isChromium = BROWSER === 'chrome' || BROWSER === 'edge' || BROWSER === 'brave';
type Driver = ReturnType<typeof import('../gecko/driver.ts').createDriver>; // type only: the import stays lazy
const driver: Promise<Driver | undefined> =
  isChromium
    ? Promise.resolve(undefined)
    : import('../gecko/driver.ts').then((m) => m.createDriver({ app: APP as Exclude<typeof APP, 'chrome' | 'edge' | 'brave'>, askExtension: ask }));
driver.catch((e) => log('driver failed', e));

// ---- scripts push ----
let lastPushed = '';
function push(): void {
  // Files are fetched only for scripts that are on: installing one turned off downloads nothing.
  const scripts = store.list().map((s) => fitMessage(s.enabled ? withAssets(s, safePush) : s));
  const key = JSON.stringify(scripts);
  if (key === lastPushed) return;
  lastPushed = key;
  const batches: ScriptFile[][] = [[]];
  let size = 0;
  for (const s of scripts) {
    const n = Buffer.byteLength(JSON.stringify(s)) + 1;
    if (size + n > MAX_NATIVE_MESSAGE && batches.at(-1)!.length) (batches.push([]), (size = 0));
    batches.at(-1)!.push(s);
    size += n;
  }
  batches.forEach((b, i) => {
    const msg: Push = { op: 'scripts', scripts: b };
    if (i < batches.length - 1) msg.partial = true;
    send(msg);
  });
}
function safePush(): void {
  try {
    push();
  } catch (e) {
    log('push failed', e);
  }
}

// ---- sync (only when sync.json exists) ----
// Scripts as of the last sync start: the watcher only syncs when they differ, so files the sync itself
// wrote cause at most one extra no-op sync, never a loop.
let syncedKey = '';
let syncing = false;
async function trySync(): Promise<void> {
  if (syncing || !syncConfigured()) return;
  syncing = true;
  try {
    syncedKey = JSON.stringify(store.list());
    const r = await lockedSync();
    if (r && (r.pushed || r.pulled || r.conflicts || r.errors.length)) log('sync', JSON.stringify(r));
  } catch (e) {
    log('sync failed', errMsg(e));
  } finally {
    syncing = false;
  }
}
const syncTimer = setInterval(trySync, 60_000);
syncTimer.unref();

let debounce: NodeJS.Timeout | undefined;
const watcher = fs.watch(store.scriptsDir(), () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    safePush();
    try {
      if (JSON.stringify(store.list()) !== syncedKey) void trySync();
    } catch (e) {
      log('sync check failed', e);
    }
  }, 100);
});
watcher.on('error', (e) => log('watch error', e));
// `@require lib/...` files: an edit there pushes again, which rereads them.
let libDebounce: NodeJS.Timeout | undefined;
const libWatcher = fs.watch(store.libDir(), { recursive: true }, () => {
  clearTimeout(libDebounce);
  libDebounce = setTimeout(safePush, 100);
});
libWatcher.on('error', (e) => log('lib watch error', e));

// ---- requests from the extension ----
// Coerced again: the extension is trusted, but the frame is still data from another process.
function handleHostRequest(m: HostRequest): void {
  if (m.op === 'gmfetch')
    return void gmFetch(String(m.key), m.req).then((result) => send({ id: m.id, ok: true, result }), (e) => send({ id: m.id, ok: false, error: errMsg(e) }));
  try {
    let result: unknown = null;
    switch (m.op) {
      // Sent again as batched pushes: one reply holding every script and its files could pass the 1 MB message cap.
      case 'resend':
        lastPushed = '';
        push();
        break;
      case 'write': store.write(String(m.scriptId), String(m.code), m.startOff === true); break;
      case 'setEnabled': store.setEnabled(String(m.scriptId), !!m.enabled); break;
      case 'remove': store.remove(String(m.scriptId)); break;
      case 'useVersion': store.useVersion(String(m.scriptId), Number(m.version)); break;
      case 'writeLib': store.writeLib(String(m.name), String(m.code)); break;
      case 'gmchunk': result = gmChunk(String(m.key), Number(m.n)); break;
      case 'gmabort': gmAbort(String(m.key)); break;
      default: unknownOp(m);
    }
    send({ id: m.id, ok: true, result });
  } catch (e) {
    send({ id: m.id, ok: false, error: errMsg(e) });
  }
}

// ---- da CLI socket ----
type Pending = { sock: net.Socket; cliId: unknown; timer: NodeJS.Timeout };
const pending = new Map<number, Pending>();
let nextId = 1;

function reply(sock: net.Socket, msg: unknown): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
}

function settle(id: number, msg: { ok: boolean; result?: unknown; error?: string }): void {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  reply(p.sock, { ...msg, id: p.cliId });
}

// Host-initiated requests to the extension (locate): answered through the same frames, same timeout.
const asks = new Map<number, { ok: (v: LocateResult) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>();
function ask(req: { op: 'locate'; tab: number | string }): Promise<LocateResult> {
  return new Promise((ok, no) => {
    const id = nextId++;
    const timer = setTimeout(() => (asks.delete(id), no(new Error('timeout: the extension did not answer'))), timeoutMs);
    asks.set(id, { ok, no, timer });
    send({ ...req, id });
  });
}
function settleAsk(id: number, m: { ok?: boolean; result?: unknown; error?: string }): boolean {
  const a = asks.get(id);
  if (!a) return false;
  asks.delete(id);
  clearTimeout(a.timer);
  if (m.ok) a.ok(m.result as LocateResult);
  else a.no(new Error(m.error ?? 'locate failed'));
  return true;
}

const decoder = createFrameDecoder((msg) => {
  const m = msg as { id?: number; op?: string; ok?: boolean; result?: unknown; error?: string };
  if (typeof m.id !== 'number') return;
  if (m.op) handleHostRequest(m as HostRequest);
  else if (!settleAsk(m.id, m)) settle(m.id, m as { ok: boolean });
});

const sockets = new Set<net.Socket>();
const server = net.createServer((sock) => {
  sockets.add(sock);
  sock.setEncoding('utf8');
  const lines = createLineDecoder((line) => {
    let req: { id?: unknown; op?: string; [k: string]: unknown };
    try {
      req = JSON.parse(line);
    } catch {
      reply(sock, { id: null, ok: false, error: 'bad json' });
      return;
    }
    // da's handshake: prove we hold the key before it trusts this socket (store.hostKey).
    if (typeof req.hello === 'string' && req.hello.length <= 64) {
      reply(sock, { proof: store.proof(KEY, req.hello) });
      return;
    }
    if (!(EXTENSION_OPS as readonly string[]).includes(String(req.op))) {
      reply(sock, { id: req.id, ok: false, error: `unknown op: ${req.op}` });
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => settle(id, { ok: false, error: 'timeout: the extension did not answer' }), timeoutMs);
    pending.set(id, { sock, cliId: req.id, timer });
    if (isChromium || !(DEVTOOLS_OPS as readonly string[]).includes(String(req.op))) send({ ...req, id });
    else
      void driver
        .then((d) => d!.handle(req as ExtensionRequest)) // only the op is checked here; the driver reads each field as data
        .then((result) => settle(id, { ok: true, result: result ?? null }))
        .catch((e) => settle(id, { ok: false, error: errMsg(e) }));
  });
  sock.on('data', (d: string) => {
    try {
      lines.push(d);
    } catch (e) {
      reply(sock, { id: null, ok: false, error: errMsg(e) });
      sock.destroy();
    }
  });
  const drop = () => {
    sockets.delete(sock);
    for (const [id, p] of pending) if (p.sock === sock) (clearTimeout(p.timer), pending.delete(id));
  };
  sock.on('close', drop);
  sock.on('error', drop);
});
const isPipe = SOCK.startsWith('\\\\.\\pipe\\');
let sockIno: number | undefined;
let listenTries = 0;
let listenRetry: NodeJS.Timeout | undefined;
server.on('error', (e: NodeJS.ErrnoException) => {
  if (isPipe && e.code === 'EADDRINUSE' && ++listenTries <= 5) {
    listenRetry = setTimeout(() => {
      if (!closing) server.listen(SOCK);
    }, 100);
    return;
  }
  log('socket server error', e);
  shutdown();
});

if (!isPipe) fs.rmSync(SOCK, { force: true }); // stale socket from a crashed host
server.once('listening', () => {
  if (!isPipe) {
    store.chmodIfPosix(SOCK, 0o600);
    sockIno = fs.statSync(SOCK).ino;
  }
  safePush();
  void trySync();
});
server.listen(SOCK);

// ---- lifecycle ----
let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  clearTimeout(listenRetry);
  clearTimeout(debounce);
  clearInterval(syncTimer);
  watcher.close();
  clearTimeout(libDebounce);
  libWatcher.close();
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  for (const s of sockets) s.destroy();
  server.close();
  // A newer host (another profile, a reconnect) may have taken the path since; its socket is not ours to remove.
  if (!isPipe && sockIno !== undefined && fs.statSync(SOCK, { throwIfNoEntry: false })?.ino === sockIno) fs.rmSync(SOCK, { force: true });
  // BiDi session must end before exit; capped so a stuck browser cannot hold the host.
  void Promise.race([driver.then((d) => d?.shutdown()).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]).then(() => process.exit(0));
}

process.stdin.on('data', (c: Buffer) => {
  try {
    decoder.push(c);
  } catch (e) {
    log('bad frame', e);
    shutdown();
  }
});
// Framing errors are caught above and shut down; anything else escaping (a bad HTTP reply, a stray rejection) is logged and survived.
process.on('uncaughtException', (e) => log('uncaught', e));
process.on('unhandledRejection', (e) => log('unhandled rejection', e));
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
