// One at a time, in order: store writes are read-modify-write, so two at once would lose one.
export function makeSerial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const job = tail.then(fn);
    tail = job.catch(() => {}); // one failure must not fail every later job
    return job;
  };
}

// `fn` never runs twice at once; calls that arrive while it runs share ONE more run afterwards, which starts after
// they were made (so it sees what they changed). The returned promise settles when the run that covers the call is done.
export function coalesce(fn: () => Promise<void>): () => Promise<void> {
  let current: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const run = () => {
    const p: Promise<void> = fn().finally(() => void (current === p && (current = null)));
    return (current = p);
  };
  return () => {
    if (!current) return run();
    return (queued ??= current.catch(() => {}).then(() => ((queued = null), run())));
  };
}
