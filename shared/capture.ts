// Transport-independent recording. The interactive ring buffers remain bounded;
// this queue sends every observed event to the host and requires durable ACKs.
export type CaptureEvent = { sequence: number; observedAt: string; method: string; params: unknown };
export type CaptureSink = (captureID: string, event: CaptureEvent) => Promise<unknown>;
export const CAPTURE_QUEUE_MAX = 64 * 1024 * 1024;
export const CAPTURE_EVENT_MAX = 32 * 1024 * 1024;

export function createCapture(captureID: string, send: CaptureSink, limits: { queueBytes: number; eventBytes: number; tasks: number; stopMs?: number } = { queueBytes: CAPTURE_QUEUE_MAX, eventBytes: CAPTURE_EVENT_MAX, tasks: 32 }) {
  let sequence = 0, queued = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let failure: Error | undefined;
  let transportFailed = false;
  const tasks = new Set<Promise<void>>();
  const jobs: (() => Promise<void>)[] = [];
  const idle = new Set<() => void>();
  let ending = false;
  const fail = (reason: unknown) => { failure ??= new Error(reason instanceof Error ? reason.message : String(reason)); };

  function push(method: string, params: unknown): void {
    if (failure) return;
    const event: CaptureEvent = { sequence: ++sequence, observedAt: new Date().toISOString(), method, params };
    let bytes: number;
    try { bytes = new TextEncoder().encode(JSON.stringify(event)).length; }
    catch (e) { fail(e); return; }
    if (bytes > limits.eventBytes || queued + bytes > limits.queueBytes) {
      fail(new Error('capture queue limit exceeded; recording is incomplete'));
      return;
    }
    queued += bytes;
    chain = chain.then(async () => {
      if (transportFailed) { queued -= bytes; return; }
      try { await send(captureID, event); }
      catch (e) { transportFailed = true; fail(e); }
      finally { queued -= bytes; }
    });
  }
  function issue(reason: string): void { push('capture.issue', { reason }); }
  function pump(): void {
    while (jobs.length && tasks.size < limits.tasks) {
      const job = jobs.shift()!;
      const p = Promise.resolve().then(job).catch((e) => issue(e instanceof Error ? e.message : 'body collection failed'));
      tasks.add(p);
      void p.finally(() => {
        tasks.delete(p); pump();
        if (!tasks.size && !jobs.length) { for (const resolve of idle) resolve(); idle.clear(); }
      });
    }
  }
  function track(job: () => Promise<void>): void {
    if (ending || failure) return;
    if (jobs.length >= 4096) { issue('pending body collection queue limit exceeded'); return; }
    jobs.push(job); pump();
  }
  async function flush(): Promise<void> {
    await chain;
    if (failure) throw failure;
  }
  async function finish() {
    ending = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      if (tasks.size || jobs.length) await new Promise<void>((resolve) => idle.add(resolve));
      push('capture.stopped', {});
      await flush();
      return { captureID, lastSequence: sequence };
    };
    try {
      return await Promise.race([work(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error('capture stop deadline exceeded; recording is incomplete');
          fail(e); jobs.length = 0; reject(e);
        }, limits.stopMs ?? 45_000);
      })]);
    } finally { clearTimeout(timer); }
  }
  return { captureID, push, issue, track, flush, finish, get failed() { return failure?.message; } };
}
export type Capture = ReturnType<typeof createCapture>;
