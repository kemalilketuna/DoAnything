import type { Kv } from '../../shared/store.ts';

// The script store's key-value map: chrome.storage.local (unlimitedStorage, so scripts and downloaded files fit).
export const chromeKv: Kv = {
  get: async (k) => (await chrome.storage.local.get(k))[k],
  set: (k, v) => chrome.storage.local.set({ [k]: v }),
  remove: (k) => chrome.storage.local.remove(k),
  keys: () => chrome.storage.local.getKeys(),
};
