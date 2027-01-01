import type { Kv } from '../../shared/store.ts';
import { checkLabel, type Profile } from '../../shared/profile.ts';

export const PROFILE_KEY = 'profile'; // { id, name? }: name only once the user gave one

// The signed-in account's email; '' when nobody is signed in, and on Gecko, which has no such API. It goes to the host on
// this computer and nowhere else.
const accountEmail = async (): Promise<string> => (await chrome.identity?.getProfileUserInfo?.({ accountStatus: 'ANY' as chrome.identity.AccountStatus }))?.email ?? '';

// Which profile this is: a random id made once, and a label (the given name, else the account, else the id).
export function makeProfile(kv: Kv, email = accountEmail) {
  let made: Promise<string> | undefined; // one at a time: two first calls at once must not make two ids
  const id = () =>
    (made ??= (async () => {
      const old = (await kv.get(PROFILE_KEY)) as { id: string } | undefined;
      if (old) return old.id;
      const fresh = crypto.randomUUID().slice(0, 8);
      await kv.set(PROFILE_KEY, { id: fresh });
      return fresh;
    })().catch((e) => ((made = undefined), Promise.reject(e))));
  return {
    id,
    async read(): Promise<Profile> {
      const i = await id();
      const { name } = (await kv.get(PROFILE_KEY)) as { name?: string };
      return { id: i, label: name ?? ((await email().catch(() => '')) || `profile-${i}`) };
    },
    async rename(name: string): Promise<void> {
      await kv.set(PROFILE_KEY, { id: await id(), name: checkLabel(name) });
    },
  };
}
