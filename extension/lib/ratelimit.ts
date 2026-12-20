// Sliding window: allow at most `max` events per `windowMs`. Records the event when allowed.
export function allowEvent(times: number[], now: number, max = 3, windowMs = 60_000): boolean {
  while (times.length && now - times[0]! >= windowMs) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}
