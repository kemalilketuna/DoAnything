import fs from 'node:fs';
import net from 'node:net';
import { createFrameDecoder, createLineDecoder, encodeFrame } from '../shared/framing.ts';
import { EXTENSION_OPS, unknownOp } from '../shared/protocol.ts';
import type { HostRequest } from '../shared/protocol.ts';
import { gmAbort, gmChunk, gmFetch } from './gmfetch.ts';
import { importIds, importScript } from './import.ts';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { lockedSync, syncConfigured } from './sync.ts';
import { createRelay } from './relay.ts';
import { errMsg } from '../shared/error.ts';

// stdout is reserved for native-messaging frames: log to stderr only.
const log = (...a: unknown[]) => console.error('[da-host]', ...a);
const timeoutMs = endpoint.requestTimeoutMs();

const send = (msg: unknown) => process.stdout.write(encodeFrame(msg));

store.ensureDirs();
const KEY = endpoint.hostKey(true)!;
// Once: on Windows a gecko host without DOANYTHING_GECKO_APP finds its app by a (slow) parent-process walk.
const APP = endpoint.hostApp();
const BROWSER = endpoint.browserOf(APP);
const SOCK = endpoint.sockPath(BROWSER);

// Gecko only: devtools ops run over the browser's DevTools server in this process; Chromium hosts never load the driver.
const isChromium = BROWSER === 'chrome' || BROWSER === 'edge' || BROWSER === 'brave';
type Driver = ReturnType<typeof import('../gecko/driver.ts').createDriver>; // type only: the import stays lazy
const relay = createRelay<net.Socket>({ send, reply, timeoutMs, isChromium, driver: () => driver });
const driver: Promise<Driver | undefined> =
  isChromium
    ? Promise.resolve(undefined)
    : import('../gecko/driver.ts').then((m) => m.createDriver({ app: APP as Exclude<typeof APP, 'chrome' | 'edge' | 'brave'>, askExtension: relay.ask }));
driver.catch((e) => log('driver failed', e));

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

// Scripts are still written by `da` straight to disk (until it goes through the extension): sync after such a change.
let debounce: NodeJS.Timeout | undefined;
const watcher = fs.watch(store.scriptsDir(), () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    try {
      if (JSON.stringify(store.list()) !== syncedKey) void trySync();
    } catch (e) {
      log('sync check failed', e);
    }
  }, 100);
});
watcher.on('error', (e) => log('watch error', e));

// ---- requests from the extension ----
// Coerced again: the extension is trusted, but the frame is still data from another process.
function handleHostRequest(m: HostRequest): void {
  if (m.op === 'gmfetch')
    return void gmFetch(String(m.key), m.req).then((result) => send({ id: m.id, ok: true, result }), (e) => send({ id: m.id, ok: false, error: errMsg(e) }));
  try {
    let result: unknown = null;
    switch (m.op) {
      case 'import': result = m.scriptId === undefined ? importIds() : importScript(String(m.scriptId)); break;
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
function reply(sock: net.Socket, msg: unknown): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
}

const decoder = createFrameDecoder((msg) => {
  const m = msg as { id?: number; op?: string; ok?: boolean; result?: unknown; error?: string };
  if (typeof m.id !== 'number') return;
  if (m.op) handleHostRequest(m as HostRequest);
  else relay.onReply(m.id, m as { ok: boolean });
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
    // da's handshake: prove we hold the key before it trusts this socket (endpoint.hostKey).
    if (typeof req.hello === 'string' && req.hello.length <= 64) {
      reply(sock, { proof: endpoint.proof(KEY, req.hello) });
      return;
    }
    if (!(EXTENSION_OPS as readonly string[]).includes(String(req.op))) {
      reply(sock, { id: req.id, ok: false, error: `unknown op: ${req.op}` });
      return;
    }
    relay.request(sock, req);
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
    relay.drop(sock);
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
  send({ op: 'ready' });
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
  relay.close();
  for (const s of sockets) s.destroy();
  server.close();
  // A newer host (another profile, a reconnect) may have taken the path since; its socket is not ours to remove.
  if (!isPipe && sockIno !== undefined && fs.statSync(SOCK, { throwIfNoEntry: false })?.ino === sockIno) fs.rmSync(SOCK, { force: true });
  // The DevTools connection must end before exit; capped so a stuck browser cannot hold the host.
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
