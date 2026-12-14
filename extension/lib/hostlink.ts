import { REQUEST_TIMEOUT_MS } from '../../shared/protocol.ts';
import type { HostRequest, Without } from '../../shared/protocol.ts';
import { errMsg } from '../../shared/error.ts';

type Port = Pick<chrome.runtime.Port, 'postMessage' | 'onMessage' | 'onDisconnect'>;
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export type HostLinkOptions = {
  connect: () => Port;
  /** A message from the host. Return true when it was a push or request; false lets it settle a pending request. */
  onMessage: (m: any) => boolean;
  /** The port was just opened. */
  onOpen: () => void;
  /** The host's first message arrived: only now do we know it runs. */
  onUp: () => void;
  /** The link went down (connect threw, or the port disconnected). */
  onDown: (reason: string) => void;
  /** Read at disconnect time (chrome.runtime.lastError is only valid inside the callback). */
  lastError?: () => string | undefined;
};

// The native port, its reconnect backoff, and the requests waiting for an answer.
export function createHostLink(o: HostLinkOptions) {
  let port: Port | null = null;
  let backoff = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, Pending>();
  let nextId = 1;

  function connect(): void {
    if (port) return;
    clearTimeout(timer);
    let p: Port;
    try {
      p = o.connect();
    } catch (e) {
      return down(errMsg(e));
    }
    port = p;
    let answered = false; // connectNative does not fail when the host is missing: only its first message says it runs
    p.onMessage.addListener((m) => {
      backoff = 1000;
      if (!answered) {
        answered = true;
        o.onUp();
      }
      if (o.onMessage(m)) return;
      if (typeof m?.id !== 'number') return;
      const w = pending.get(m.id);
      if (!w) return;
      pending.delete(m.id);
      clearTimeout(w.timer);
      if (m.ok) w.resolve(m.result);
      else w.reject(new Error(m.error ?? 'host error'));
    });
    p.onDisconnect.addListener(() => {
      const reason = o.lastError?.() ?? 'host disconnected';
      if (port === p) down(reason);
    });
    o.onOpen();
  }

  function down(reason: string): void {
    port = null;
    for (const [id, w] of pending) {
      clearTimeout(w.timer);
      w.reject(new Error('host disconnected'));
      pending.delete(id);
    }
    o.onDown(reason);
    clearTimeout(timer);
    timer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  }

  function request(msg: Without<HostRequest, 'id'>, ms = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!port) return Promise.reject(new Error('host not connected'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error('host request timed out'));
      }, ms);
      pending.set(id, { resolve, reject, timer: t });
      try {
        port!.postMessage({ id, ...msg });
      } catch (e) {
        clearTimeout(t);
        pending.delete(id);
        reject(e as Error);
      }
    });
  }

  return {
    connect,
    request,
    /** Send a message with no pending slot (answers to host requests); dropped when down. */
    post: (m: unknown) => port?.postMessage(m),
    get isOpen() {
      return port !== null;
    },
    resetBackoff: () => void (backoff = 1000),
  };
}
