// One browser profile. The extension makes the id once; the label is for people: the account's email, or a name the user gave.
export type Profile = { id: string; label: string };

// The id is part of a socket's file name, so the host checks it; short because such a path may be 103 bytes at most.
export const isProfileId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}$/.test(s);

export const MAX_LABEL = 100;
export function checkLabel(name: string): string {
  const l = name.trim();
  if (!l || l.length > MAX_LABEL || /\p{C}/u.test(l)) throw new Error(`a profile name is 1 to ${MAX_LABEL} characters, with no control characters`);
  return l;
}
