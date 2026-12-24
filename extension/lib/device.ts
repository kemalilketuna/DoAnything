import { bothOn, BOTH_OFF, DEVICE_MODES } from '../../shared/device.ts';
import { errMsg } from '../../shared/error.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { emulate, endEmulation } from './cdp.ts';
import { makeSerial } from './serial.ts';

type Req = Extract<ExtensionRequest, { op: 'device' }>;

const LOAD_MS = 6000; // under the host's request timeout
const serial = makeSerial(); // two mode switches at once would leave two modes on

async function inPage(tabId: number, code: string): Promise<unknown> {
  const [r] = await chrome.userScripts.execute({ target: { tabId }, js: [{ code }], injectImmediately: true });
  if (r?.error) throw new Error(r.error);
  return r?.result;
}

// Only one mode at a time: each switch ends the others first. The frames of `both` are page DOM; the rest is debugger emulation
// (on Zen/Firefox the host's, gecko/device.ts, which asks here for the frames only: `both` and `off`).
export function handleDevice(req: Req, tab: chrome.tabs.Tab): Promise<string> {
  const { mode } = req;
  const tabId = tab.id!;
  const web = /^https?:/.test(tab.url ?? '');
  // Without user scripts (or on a browser page) there can be no overlay to remove.
  const removeFrames = async () => {
    if (web && !!chrome.userScripts?.execute) await inPage(tabId, BOTH_OFF);
  };
  return serial(async () => {
    if (!DEVICE_MODES.includes(mode)) throw new Error(`device mode must be one of: ${DEVICE_MODES.join(', ')}`);
    if (mode === 'off') {
      await removeFrames();
      if (!import.meta.env.FIREFOX) await endEmulation(tabId);
      return 'off';
    }
    if (mode === 'both') {
      if (!web) throw new Error('both needs an http(s) page');
      if (!chrome.userScripts?.execute) throw new Error('user scripts are off (see da doctor)');
      const before = import.meta.env.FIREFOX ? undefined : await endEmulation(tabId);
      if (!import.meta.env.FIREFOX) await emulate(tabId, 'both'); // before the frames: they must load as a phone's
      const why = await inPage(tabId, bothOn(LOAD_MS)).catch(errMsg);
      if (why === '') return 'both';
      if (!import.meta.env.FIREFOX) await endEmulation(tabId);
      if (before && before !== 'both') await emulate(tabId, before);
      throw new Error(`${String(why ?? 'the frames could not be added')}; use "da device ${tabId} phone" or "tablet" instead`);
    }
    if (import.meta.env.FIREFOX) throw new Error(`da device ${mode} on Zen/Firefox is done by the da host, and this one is too old for it: update DoAnything (run its installer again)`);
    await removeFrames();
    return emulate(tabId, mode);
  });
}
