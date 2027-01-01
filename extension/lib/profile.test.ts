import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isProfileId } from '../../shared/profile.ts';
import type { Kv } from '../../shared/store.ts';
import { makeProfile } from './profile.ts';

const mem = (): Kv => {
  const m = new Map<string, unknown>();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] };
};

test('a profile keeps one id; its label is the given name, else the account, else the id', async () => {
  const kv = mem();
  let email = '';
  const p = makeProfile(kv, async () => email);
  const [a, b] = await Promise.all([p.read(), p.read()]); // at once: still one id
  assert.ok(isProfileId(a.id));
  assert.deepEqual([b, a.label], [a, `profile-${a.id}`]);
  email = 'me@example.com';
  assert.deepEqual(await makeProfile(kv, async () => email).read(), { id: a.id, label: email });
  await p.rename(' Work ');
  assert.deepEqual(await p.read(), { id: a.id, label: 'Work' });
  for (const bad of ['', '  ', 'a\tb', 'x'.repeat(101)]) await assert.rejects(p.rename(bad), /profile name/);
  assert.equal((await makeProfile(mem(), async () => { throw new Error('no identity'); }).read()).label.slice(0, 8), 'profile-');
});
