import { DEVTOOLS_OPS } from '../shared/protocol.ts';
import type { ExtensionRequest, LocateResult } from '../shared/protocol.ts';
import { errMsg } from '../shared/error.ts';

type Msg = { ok: boolean; result?: unknown; error?: string };
type Driver = { handle(req: ExtensionRequest): Promise<unknown> };

// Requests from da sockets to the extension (or, for devtools ops on Gecko, to the driver), and the host's own asks.
// `S` is the socket type: the relay only hands it back to `reply`.
export function createRelay<S>({ send, reply, timeoutMs, isChromium, driver }: {
  send: (msg: unknown) => void;
  reply: (sock: S, msg: unknown) => void;
  timeoutMs: number;
  isChromium: boolean;
  driver: () => Promise<Driver | undefined>;
}) {
  const pending = new Map<number, { sock: S; cliId: unknown; timer: NodeJS.Timeout }>();
  // Host-initiated requests to the extension (locate): answered through the same frames, same timeout.
  const asks = new Map<number, { ok: (v: LocateResult) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>();
  let nextId = 1;
  const calls = new Map<number, { ok: (value: unknown) => void; no: (error: Error) => void; timer: NodeJS.Timeout }>();

  function settle(id: number, msg: Msg): void {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    reply(p.sock, { ...msg, id: p.cliId });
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

  return {
    invoke(req: import('../shared/protocol.ts').Without<import('../shared/protocol.ts').ExtensionRequest, 'id'>, ms = 60_000): Promise<unknown> {
      return new Promise((ok, no) => {
        const id = nextId++;
        const timer = setTimeout(() => { calls.delete(id); no(new Error('recording source did not acknowledge the request')); }, ms);
        calls.set(id, { ok, no, timer });
        send({ ...req, id });
      });
    },
    ask(req: { op: 'locate'; tab: number | string }): Promise<LocateResult> {
      return new Promise((ok, no) => {
        const id = nextId++;
        const timer = setTimeout(() => (asks.delete(id), no(new Error('timeout: the extension did not answer'))), timeoutMs);
        asks.set(id, { ok, no, timer });
        send({ ...req, id });
      });
    },
    // A da request (op already checked): to the extension, or to the Gecko driver for devtools ops.
    request(sock: S, req: { id?: unknown; op?: string; [k: string]: unknown }): void {
      const id = nextId++;
      const timer = setTimeout(() => settle(id, { ok: false, error: 'timeout: the extension did not answer' }), timeoutMs);
      pending.set(id, { sock, cliId: req.id, timer });
      if (isChromium || !(DEVTOOLS_OPS as readonly string[]).includes(String(req.op))) send({ ...req, id });
      else
        void driver()
          .then((d) => d!.handle(req as ExtensionRequest)) // only the op is checked here; the driver reads each field as data
          .then((result) => settle(id, { ok: true, result: result ?? null }))
          .catch((e) => settle(id, { ok: false, error: errMsg(e) }));
    },
    // A reply frame from the extension: an ask first, else a da request.
    onReply(id: number, m: Msg): void {
      const c = calls.get(id);
      if (c) {
        calls.delete(id); clearTimeout(c.timer);
        if (m.ok) c.ok(m.result); else c.no(new Error(m.error ?? 'recording source failed'));
        return;
      }
      if (!settleAsk(id, m)) settle(id, m);
    },
    // The socket went away: nobody is left to answer.
    drop(sock: S): void {
      for (const [id, p] of pending) if (p.sock === sock) (clearTimeout(p.timer), pending.delete(id));
    },
    close(): void {
      for (const c of calls.values()) { clearTimeout(c.timer); c.no(new Error('host closed during recording control')); }
      calls.clear();
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };
}
