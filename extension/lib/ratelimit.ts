// Sliding window: allow at most `max` events per `windowMs`. Records the event when allowed.
export function allowEvent(times: number[], now: number, max = 3, windowMs = 60_000): boolean {
  while (times.length && now - times[0]! >= windowMs) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}

// allowEvent per key (e.g. a script id). Entries whose events all expired are dropped on every call, so the map stays bounded.
export function allowKeyed(byKey: Map<string, number[]>, key: string, now: number, max: number, windowMs = 60_000): boolean {
  for (const [k, t] of byKey) if (t.length && now - t[t.length - 1]! >= windowMs) byKey.delete(k);
  const times = byKey.get(key) ?? [];
  const ok = allowEvent(times, now, max, windowMs);
  if (times.length) byKey.set(key, times);
  return ok;
}
