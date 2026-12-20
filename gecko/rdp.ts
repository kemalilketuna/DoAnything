import net from 'node:net';
import { MAX_FRAME } from '../shared/framing.ts';
import { errMsg } from '../shared/error.ts';

// Firefox DevTools remote debugging protocol: `<len>:<json>` frames over a raw socket (not WebSocket).
export type Transport = { write(b: Buffer): void; close(): void; ondata?: (b: Buffer) => void; onclose?: () => void };
export type RdpPacket = { from?: string; type?: string; [k: string]: any };
export type Rdp = {
  hello: RdpPacket; // the root actor's first packet
  /** One outstanding request per actor (replies come back in order); resolves with the reply packet. */
  request(to: string, type: string, params?: object, ms?: number): Promise<RdpPacket>;
  /** For requests that never reply (e.g. unwatchResources). */
  oneway(to: string, type: string, params?: object): void;
  /** Unsolicited packets (they carry a `type`), by type. Returns the unsubscribe function. */
  on(type: string, fn: (p: RdpPacket) => void): () => void;
  close(): void;
};

export class RdpRefused extends Error {
  constructor(where: string) { super(`connection refused: ${where}`); }
}

const CLOSED = 'RDP connection closed';
const MAX_HEADER = 12; // digits of the length prefix, plus ':'

type Waiter = { msg: Buffer; ok: (p: RdpPacket) => void; no: (e: Error) => void; timer: ReturnType<typeof setTimeout>; dead?: boolean };

const frame = (o: object) => {
  const body = Buffer.from(JSON.stringify(o));
  if (body.length > MAX_FRAME) throw new Error(`RDP request too large: ${body.length} bytes`);
  return Buffer.concat([Buffer.from(`${body.length}:`), body]);
};

/** Wraps a transport; `ready` resolves with the root `hello`. Use connectRdp for a real socket. */
export function createRdp(t: Transport): { ready: Promise<Rdp>; fail(e: Error): void } {
  let chunks: Buffer[] = [], held = 0, need = 1; // held bytes; no parse is tried until `need` of them are there (linear copying)
  let err: Error | undefined;
  let hello: RdpPacket | undefined;
  let rdp!: Rdp;
  let gotHello!: (r: Rdp) => void, noHello!: (e: Error) => void;
  const ready = new Promise<Rdp>((ok, no) => { gotHello = ok; noHello = no; });
  ready.catch(() => {});
  const queues = new Map<string, Waiter[]>();
  const subs = new Set<{ type: string; fn: (p: RdpPacket) => void }>();

  const fail = (e: Error) => {
    if (err) return;
    err = e;
    noHello(e);
    for (const q of queues.values()) for (const w of q) { clearTimeout(w.timer); w.no(e); }
    queues.clear();
    subs.clear();
    t.close();
  };
  t.onclose = () => fail(new Error(CLOSED));

  const dispatch = (p: RdpPacket) => {
    if (!hello) { hello = p; rdp = api(p); gotHello(rdp); return; }
    const q = p.from ? queues.get(p.from) : undefined;
    // a reply has no `type` (errors never do); a packet with a `type` is an event even while a request is pending
    if (q?.length && (p.error || p.type === undefined)) {
      const w = q.shift()!;
      clearTimeout(w.timer);
      if (q.length) t.write(q[0].msg); else queues.delete(p.from!);
      if (w.dead) return;
      if (p.error) w.no(new Error(`${p.error}: ${p.message}`)); else w.ok(p);
      return;
    }
    if (p.type) for (const s of [...subs]) if (s.type === p.type) s.fn(p);
  };

  t.ondata = (chunk) => {
    if (err) return;
    chunks.push(chunk);
    held += chunk.length;
    if (held < need) return;
    let buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
    try {
      for (;;) {
        need = 0;
        const i = buf.subarray(0, MAX_HEADER).indexOf(':');
        if (i < 0) { if (buf.length >= MAX_HEADER) throw new Error('malformed RDP frame header'); break; }
        const head = buf.subarray(0, i).toString('latin1');
        if (!/^\d+$/.test(head)) throw new Error('malformed RDP frame header');
        const n = Number(head);
        if (n > MAX_FRAME) throw new Error(`RDP frame too large: ${n} bytes`);
        if (buf.length < i + 1 + n) { need = i + 1 + n; break; } // bounded: at most MAX_FRAME + header is ever held
        const body = buf.subarray(i + 1, i + 1 + n).toString('utf8');
        buf = buf.subarray(i + 1 + n);
        let p: RdpPacket;
        try { p = JSON.parse(body); } catch { throw new Error('malformed RDP frame body'); }
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('malformed RDP frame body');
        dispatch(p);
      }
      chunks = buf.length ? [buf] : [];
      held = buf.length;
      if (!(need > held)) need = held + 1;
    } catch (e) { fail(new Error(`${errMsg(e)} (${CLOSED})`)); } // CLOSED in the text makes the session drop this connection
  };

  const api = (h: RdpPacket): Rdp => ({
    hello: h,
    request(to, type, params = {}, ms = 15000) {
      if (err) return Promise.reject(new Error(CLOSED));
      return new Promise((ok, no) => {
        const w: Waiter = { msg: frame({ to, type, ...params }), ok, no, timer: undefined as any };
        let q = queues.get(to);
        if (!q) queues.set(to, q = []);
        w.timer = setTimeout(() => {
          no(new Error(`RDP ${type} timed out`));
          // shortcut: a timed-out request already on the wire stays queued so its late reply is not
          // mistaken for the next one's; an actor that never answers keeps blocking its own queue.
          if (q![0] === w) w.dead = true; else q!.splice(q!.indexOf(w), 1);
        }, ms);
        q.push(w);
        if (q.length === 1) t.write(w.msg);
      });
    },
    oneway(to, type, params = {}) { if (!err) t.write(frame({ to, type, ...params })); },
    on(type, fn) { const s = { type, fn }; subs.add(s); return () => { subs.delete(s); }; },
    close() { fail(new Error(CLOSED)); },
  });

  return { ready, fail };
}

/** `target` is a Unix socket path, or a TCP port on 127.0.0.1. */
export function connectRdp(target: string | number, { timeoutMs = 5000 } = {}): Promise<Rdp> {
  const where = typeof target === 'number' ? `127.0.0.1:${target}` : target;
  const sock = typeof target === 'number' ? net.connect(target, '127.0.0.1') : net.connect(target);
  const t: Transport = { write: (b) => { sock.write(b); }, close: () => sock.destroy() };
  const { ready, fail } = createRdp(t);
  sock.on('data', (b: Buffer) => t.ondata?.(b));
  sock.on('close', () => t.onclose?.());
  const timer = setTimeout(() => fail(new Error(`RDP connect timed out: ${where}`)), timeoutMs);
  sock.on('error', (e: NodeJS.ErrnoException) =>
    fail(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? new RdpRefused(where) : e));
  return ready.finally(() => clearTimeout(timer));
}
