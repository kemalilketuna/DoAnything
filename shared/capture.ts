import { errMsg } from './error.ts';
import { limitOpResult } from './protocol.ts';

// `da capture`: everything the browser tells about a tab's network and console goes to the host at once, which writes it to
// disk (host/capture.ts). Events are numbered, so the host sees when one is missing.
export type CaptureEvent = { sequence: number; observedAt: string; method: string; params: unknown };
export type CaptureSink = (key: string, event: CaptureEvent) => void;

export const DRAIN_MS = 30_000; // how long `stop` waits for bodies still being read
const READS_MAX = 5000;

export function createCapture(key: string, send: CaptureSink, drainMs = DRAIN_MS) {
  let sequence = 0;
  let over = false;
  const reads = new Set<Promise<void>>();
  const emit = (method: string, params: unknown) => {
    if (over) return;
    try { send(key, { sequence: ++sequence, observedAt: new Date().toISOString(), method, params }); } catch {} // the host sees the gap
  };
  const end = (reason?: string) => {
    emit('capture.stopped', { ...(reason ? { reason } : {}), unread: reads.size });
    over = true;
  };
  return {
    key,
    /** An event as the browser sent it. */
    push(method: string, params: unknown): void {
      try { limitOpResult(params); } catch (e) { return emit('capture.lost', { method, reason: errMsg(e) }); }
      emit(method, params);
    },
    /** Something that has to be asked for (a body, headers): becomes `capture.<part>`, or `capture.missing` with the reason. */
    read(requestId: string, part: string, get: () => Promise<object>): void {
      if (over) return;
      const job = (reads.size < READS_MAX ? get() : Promise.reject(new Error('too many at once')))
        .then((r) => emit(`capture.${part}`, limitOpResult({ requestId, ...r })))
        .catch((e) => emit('capture.missing', { requestId, part, reason: errMsg(e).slice(0, 300) }))
        .finally(() => void reads.delete(job));
      reads.add(job);
    },
    /** At once. With a reason it was cut off: the host keeps it as incomplete. */
    end,
    /** What `stop` does: waits for the reads, then ends. */
    async finish(): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(reads), new Promise((r) => (timer = setTimeout(r, drainMs)))]);
      clearTimeout(timer);
      end();
    },
  };
}
export type Capture = ReturnType<typeof createCapture>;

export const alreadyCaptured = (tabId: number) => new Error(`tab ${tabId} is already being captured: "da capture stop ${tabId}" ends that one`);
