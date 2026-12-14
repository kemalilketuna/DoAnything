import { HOST_NAME } from '../../shared/constants.ts';
import { runsHere } from '../../shared/matchPattern.ts';
import { tabMatches } from '../../shared/page.ts';
import { readCapped } from '../lib/gmfetch.ts';
import { handleActions } from '../lib/actions.ts';
import { handleCdp, initCdp } from '../lib/cdp.ts';
import { GM_VALUES_PREFIX, initGmBridge } from '../lib/gmbridge.ts';
import { handleInspect } from '../lib/inspect.ts';
import { ICON_THEME_KEY, showIcon } from '../lib/icon.ts';
import { ACTION_OPS, capResult, CDP_OPS, EXTENSION_OPS, INSPECT_OPS, limitOpResult, REQUEST_TIMEOUT_MS } from '../../shared/protocol.ts';
import type { ExtensionRequest, LocateRequest, LocateResult, ScriptFile } from '../../shared/protocol.ts';
import { buildState, createPushMerger, diffRegs } from '../../shared/registry.ts';
import type { Reg, Status } from '../../shared/registry.ts';
import { abortSnippet, gateCode, headerVersion, isNewer, isValidId, parseHeader } from '../../shared/userscript.ts';
import { errMsg } from '../../shared/error.ts';
import { checkNavUrl, NAV_TIMEOUT_MS } from '../../shared/page.ts';
import { readStatus, STATUS_KEY, writeUpdates } from '../lib/status.ts';
import type { Updates } from '../lib/status.ts';

const log = (...a: unknown[]) => console.warn('[da]', ...a);

export default defineBackground(() => {
  // ---- status for the UI (chrome.storage.session) ----
  let statusChain: Promise<unknown> = Promise.resolve();
  const patchStatus = (patch: Partial<Status>) => {
    statusChain = statusChain
      .then(async () => {
        const cur = (await readStatus()) ?? {
          connected: false,
          lastError: null,
          userScriptsAvailable: false,
          scripts: [],
        };
        await chrome.storage.session.set({ [STATUS_KEY]: { ...cur, ...patch } });
      })
      .catch((e) => log('status', e));
    return statusChain;
  };
  async function userScriptsAvailable(): Promise<boolean> {
    try {
      await chrome.userScripts.getScripts();
      return true;
    } catch {
      return false; // API missing or "Allow User Scripts" toggle off
    }
  }

  // ---- native connection ----
  let port: chrome.runtime.Port | null = null;
  let backoff = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;
  const merge = createPushMerger();

  function connect(): void {
    if (port) return;
    clearTimeout(timer);
    let p: chrome.runtime.Port;
    try {
      p = chrome.runtime.connectNative(HOST_NAME);
    } catch (e) {
      return void onDown(errMsg(e));
    }
    port = p;
    let answered = false; // connectNative does not fail when the host is missing: only its first message says it runs
    p.onMessage.addListener((m) => {
      backoff = 1000;
      if (!answered) {
        answered = true;
        void patchStatus({ connected: true, lastError: null });
      }
      onNative(m);
    });
    p.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message ?? 'host disconnected';
      if (port === p) onDown(reason);
    });
    void userScriptsAvailable().then((userScriptsAvailable) => patchStatus({ userScriptsAvailable }));
  }
  function onDown(reason: string): void {
    port = null;
    merge.reset();
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error('host disconnected'));
      pending.delete(id);
    }
    void patchStatus({ connected: false, lastError: reason });
    clearTimeout(timer);
    timer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  }

  function hostRequest(msg: Record<string, unknown>, ms = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!port) return Promise.reject(new Error('host not connected'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error('host request timed out'));
      }, ms);
      pending.set(id, { resolve, reject, timer: t });
      try {
        port!.postMessage({ id, ...msg });
      } catch (e) {
        clearTimeout(t);
        pending.delete(id);
        reject(e as Error);
      }
    });
  }

  function answer(id: number, job: Promise<unknown>): void {
    job.then(
      (result) => port?.postMessage({ id, ok: true, result }),
      (e) => port?.postMessage({ id, ok: false, error: errMsg(e) }),
    );
  }

  function onNative(m: any): void {
    if (m?.op === 'scripts') {
      const all = merge(m);
      if (all) syncQueue = syncQueue.then(() => sync(all)).catch((e) => log('sync', e));
    } else if (import.meta.env.FIREFOX && m?.op === 'locate') {
      answer(m.id, locate(m as LocateRequest));
    } else if ((EXTENSION_OPS as readonly string[]).includes(m?.op)) {
      answer(m.id, handle(m as ExtensionRequest));
    } else if (typeof m?.id === 'number') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error ?? 'host error'));
    }
  }

  // ---- scripts sync ----
  let live: Status['scripts'] | null = null; // this worker's view; after a restart, the stored status
  let syncQueue: Promise<unknown> = Promise.resolve();
  const { tokenFor, listenUserScripts } = initGmBridge(async () => live ?? (await readStatus())?.scripts ?? [], hostRequest);

  async function tabsFor(r: Reg): Promise<number[]> {
    try {
      const tabs = await chrome.tabs.query({ url: r.matches });
      // Regexes are skipped here (a hostile one can hang the worker); the page's own gate still applies them.
      const w = { ...r, includeRegexes: undefined, excludeRegexes: undefined };
      return tabs.filter((t) => t.id != null && t.url && runsHere(w, t.url)).map((t) => t.id!);
    } catch {
      return [];
    }
  }
  async function runIn(tabs: number[], r: Reg, js: Reg['js'] = r.js, allFrames = r.allFrames): Promise<void> {
    if (!chrome.userScripts?.execute) return;
    // Script code is gated per frame (execute reaches frames its rules never matched); an abort snippet only stops the script.
    const i = live?.find((s) => s.id === r.id);
    const gated = js === r.js ? js.map((j) => ({ code: gateCode(j.code, i ?? r) })) : js;
    await Promise.all(
      tabs.map(async (tabId) => {
        try {
          await chrome.userScripts.execute({ target: { tabId, allFrames }, js: gated as [Reg['js'][0]], world: r.world, ...(r.worldId ? { worldId: r.worldId } : {}), injectImmediately: true });
        } catch {} // chrome:// pages, discarded tabs, API missing...
      }),
    );
  }
  const abortJs = (r: Reg) => [{ code: abortSnippet(r.id) }];

  async function sync(files: ScriptFile[]): Promise<void> {
    const tokens = new Map(await Promise.all(files.map(async (f) => [f.id, await tokenFor(f.id)] as const)));
    const { regs, infos } = buildState(files, (id) => tokens.get(id)!);
    live = infos; // before any injection: a script's first GM call must find itself
    const available = await userScriptsAvailable();
    if (!available) return void (await patchStatus({ userScriptsAvailable: false, scripts: infos }));
    const current = (await chrome.userScripts.getScripts()) as Reg[];
    const { add, update, remove } = diffRegs(regs, current);
    const failed = new Map<string, string>();
    const attempt = async (id: string, fn: () => Promise<void>) => {
      try {
        await fn();
        return true;
      } catch (e) {
        failed.set(id, errMsg(e));
        return false;
      }
    };
    // Granted scripts' own worlds may message the extension; the default world may not.
    for (const r of regs) if (r.worldId) await attempt(r.id, () => chrome.userScripts.configureWorld({ worldId: r.worldId, messaging: true }));
    for (const r of add) if (await attempt(r.id, () => chrome.userScripts.register([r]))) await runIn(await tabsFor(r), r);
    for (const { old, next } of update) {
      if (!(await attempt(next.id, () => chrome.userScripts.update([next])))) {
        await chrome.userScripts.unregister({ ids: [next.id] }).catch(() => {}); // fail closed: not the old, maybe broader registration
        continue;
      }
      const nowTabs = new Set(await tabsFor(next));
      const oldTabs = await tabsFor(old);
      const moved = old.world !== next.world || old.worldId !== next.worldId;
      await runIn(moved ? oldTabs : oldTabs.filter((t) => !nowTabs.has(t)), old, abortJs(old), true);
      await runIn([...nowTabs], next);
    }
    if (remove.length) {
      const oldTabs = await Promise.all(remove.map(async (r) => [r, await tabsFor(r)] as const));
      for (const [r, tabs] of oldTabs) {
        if (await attempt(r.id, () => chrome.userScripts.unregister({ ids: [r.id] }))) await runIn(tabs, r, abortJs(r), true);
      }
    }
    for (const r of current) if (r.worldId && !regs.some((x) => x.worldId === r.worldId)) await chrome.userScripts.resetWorldConfiguration(r.worldId).catch(() => {});
    // A deleted script's stored values go with it; a disabled one keeps them.
    // Only for a complete, non-empty push (merge() returns the list only on the final non-partial message): an empty list
    // is what a host that failed to load its scripts sends, and must not wipe every script's values.
    const gone = !files.length ? [] : (await chrome.storage.local.getKeys()).filter((k) => k.startsWith(GM_VALUES_PREFIX) && !files.some((f) => GM_VALUES_PREFIX + f.id === k));
    if (gone.length) await chrome.storage.local.remove(gone);
    const scripts = infos.map((i) => (failed.has(i.id) ? { ...i, error: failed.get(i.id) } : i));
    await patchStatus({ userScriptsAvailable: true, scripts });
  }

  // ---- requests from the host ----
  async function resolveTab(tab: number | string): Promise<chrome.tabs.Tab> {
    if (typeof tab === 'number') {
      try {
        return await chrome.tabs.get(tab);
      } catch {
        throw new Error(`no tab with id ${tab}`);
      }
    }
    const m = (await chrome.tabs.query({})).filter((x) => tabMatches(x.url, tab));
    if (!m.length) throw new Error(`no open tab matches "${tab}"`);
    if (m.length > 1) throw new Error(`"${tab}" matches ${m.length} tabs, use an id: ${m.map((x) => `${x.id} ${x.url}`).join(', ')}`);
    return m[0]!;
  }

  // Gecko: the host's BiDi driver finds a tab by the nonce this leaves in the page's main world.
  async function locate(req: LocateRequest): Promise<LocateResult> {
    const t = await resolveTab(req.tab);
    const nonce = crypto.randomUUID();
    try {
      await chrome.scripting.executeScript({ target: { tabId: t.id!, frameIds: [0] }, world: 'MAIN', func: (n: string) => void ((globalThis as any)[Symbol.for('doanything.locate')] = n), args: [nonce] });
    } catch {
      throw new Error('cannot inspect this page (about: pages and the add-on store are not scriptable)');
    }
    return { tabId: t.id!, url: t.url ?? '', active: !!t.active, windowId: t.windowId, nonce };
  }

  async function handle(req: ExtensionRequest): Promise<unknown> {
    if (req.op === 'tabs') {
      return (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId }));
    }
    if (req.op === 'open') {
      checkNavUrl(req.url);
      const created = await chrome.tabs.create({ url: req.url, active: false });
      const id = created.id!;
      let onUpd: ((i: number, c: { status?: string }) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          onUpd = (i, c) => i === id && c.status === 'complete' && resolve();
          chrome.tabs.onUpdated.addListener(onUpd);
          timer = setTimeout(() => reject(new Error('timeout: the page did not finish loading')), NAV_TIMEOUT_MS);
          chrome.tabs.get(id).then((t) => t.status === 'complete' && resolve(), reject);
        });
      } catch (e) {
        await chrome.tabs.remove(id).catch(() => {});
        throw e;
      } finally {
        clearTimeout(timer);
        if (onUpd) chrome.tabs.onUpdated.removeListener(onUpd);
      }
      const t = await chrome.tabs.get(id);
      return { id, url: t.url, title: t.title };
    }
    if (req.op === 'status')
      return { browser: import.meta.env.FIREFOX ? 'firefox' : 'chrome', version: chrome.runtime.getManifest().version, userScriptsAvailable: await userScriptsAvailable() };
    const tab = await resolveTab(req.tab);
    if (!import.meta.env.FIREFOX && (CDP_OPS as readonly string[]).includes(req.op)) return limitOpResult(await handleCdp(req as Parameters<typeof handleCdp>[0], tab.id!));
    if (req.op === 'close') {
      await chrome.tabs.remove(tab.id!);
      return null;
    }
    if (req.op === 'eval') {
      if (!chrome.userScripts?.execute)
        throw new Error(import.meta.env.FIREFOX ? 'user scripts are off: click "Grant permissions" in the DoAnything page (see da doctor)' : 'user scripts are off: turn on "Allow User Scripts" for DoAnything in chrome://extensions (see da doctor)');
      const res = await chrome.userScripts.execute({ target: { tabId: tab.id! }, js: [{ code: req.code }], injectImmediately: true, ...(req.main ? { world: 'MAIN' as const } : {}) });
      const first = res[0];
      if (!first) throw new Error('no result (frame not available)');
      if (first.error) throw new Error(first.error);
      return capResult(first.result);
    }
    if (!import.meta.env.FIREFOX && (INSPECT_OPS as readonly string[]).includes(req.op)) return limitOpResult(await handleInspect(req as Parameters<typeof handleInspect>[0], tab));
    if (!import.meta.env.FIREFOX && (ACTION_OPS as readonly string[]).includes(req.op)) return limitOpResult(await handleActions(req as Parameters<typeof handleActions>[0], tab.id!));
    throw new Error(`op not implemented yet: ${req.op}`);
  }

  // Menu commands live in the script's own world; the popup reads and runs them there.
  async function inWorld(tabId: number, scriptId: string, code: string): Promise<unknown> {
    if (!isValidId(scriptId)) throw new Error('bad script id');
    const [r] = await chrome.userScripts.execute({ target: { tabId }, worldId: scriptId, js: [{ code }], injectImmediately: true });
    if (r?.error) throw new Error(r.error);
    return r?.result ?? null;
  }

  function reconnect(): Promise<unknown> {
    backoff = 1000;
    if (port) {
      // Port already open: force a resync (e.g. after "Allow User Scripts" was turned on).
      // The scripts arrive as pushes ahead of this answer; wait for them to be applied.
      return hostRequest({ op: 'resend' }).then(() => syncQueue);
    }
    connect();
    return Promise.resolve(null);
  }
  chrome.permissions.onAdded.addListener(() => {
    // shortcut: if the API only shows up after a restart, reload once; unverified, a grant needs the browser's prompt.
    if (!listenUserScripts() && import.meta.env.FIREFOX) return chrome.runtime.reload();
    void reconnect().catch((e) => log('reconnect', e));
  });

  // ---- UI bridge (own extension pages only) ----
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    let job: Promise<unknown>;
    if (msg?.op === 'reconnect') job = reconnect();
    else if (msg?.op === 'write') job = hostRequest({ op: 'write', scriptId: String(msg.scriptId), code: String(msg.code), startOff: msg.startOff === true });
    else if (msg?.op === 'setEnabled') job = hostRequest({ op: 'setEnabled', scriptId: String(msg.scriptId), enabled: !!msg.enabled });
    else if (msg?.op === 'remove') job = hostRequest({ op: 'remove', scriptId: String(msg.scriptId) });
    else if (msg?.op === 'useVersion') job = hostRequest({ op: 'useVersion', scriptId: String(msg.scriptId), version: Number(msg.version) });
    else if (msg?.op === 'writeLib') job = hostRequest({ op: 'writeLib', name: String(msg.name), code: String(msg.code) });
    else if (msg?.op === 'menus') job = inWorld(Number(msg.tabId), String(msg.scriptId), 'globalThis.__daMenu?.list() ?? []');
    else if (msg?.op === 'runMenu') job = inWorld(Number(msg.tabId), String(msg.scriptId), `void globalThis.__daMenu?.run(${Number(msg.cmd)})`);
    else return false;
    job.then(
      (result) => sendResponse({ ok: true, result }),
      (e) => sendResponse({ ok: false, error: errMsg(e) }),
    );
    return true;
  });

  // ---- install from a .user.js link, and updates ----
  // Opening a userscript URL shows our install page beside it, where a person sees what it can do before it runs.
  // One offer per load: onUpdated fires several times while a tab loads. Forgotten when the load ends,
  // so clicking install again or reloading the .user.js page offers it again.
  const offered = new Set<number>();
  chrome.tabs.onUpdated.addListener((tabId, c, tab) => {
    if (c.status === 'complete') return void offered.delete(tabId);
    const url = c.url ?? (c.status === 'loading' ? tab.url : undefined);
    if (!url || !/^https:\/\/[^?#]+\.user\.js([?#]|$)/i.test(url) || offered.has(tabId)) return;
    offered.add(tabId);
    void chrome.tabs.create({ url: chrome.runtime.getURL('/manager.html#/install?url=' + encodeURIComponent(url)), index: tab.index + 1, openerTabId: tabId, active: false });
  });

  // Once a day: note newer versions in storage ("updates"). Never applied here: a person reviews each one on the install page.
  async function checkUpdates(): Promise<void> {
    const st = await readStatus();
    const updates: Updates = {};
    for (const s of st?.scripts ?? []) {
      const p = parseHeader(s.code);
      if (!p.ok) continue;
      const code = p.meta.downloadURL || p.meta.updateURL;
      const check = p.meta.updateURL || code;
      if (!check?.startsWith('https://') || !code.startsWith('https://')) continue;
      try {
        const r = await fetch(check, { credentials: 'omit', signal: AbortSignal.timeout(15_000) });
        const v = r.ok && r.url.startsWith('https://') ? headerVersion(await readCapped(r, 200_000)) : '';
        if (v && isNewer(v, p.meta.version)) updates[s.id] = { version: v, url: code };
      } catch {} // offline, moved: try again tomorrow
    }
    await writeUpdates(updates);
  }
  chrome.alarms.onAlarm.addListener((a) => a.name === 'updates' && void checkUpdates());
  void chrome.alarms.get('updates').then((a) => void (a ?? chrome.alarms.create('updates', { delayInMinutes: 1, periodInMinutes: 24 * 60 })));

  // setIcon does not outlive the browser session: set it again from the saved theme on every start.
  void chrome.storage.local.get(ICON_THEME_KEY).then((r) => showIcon(r[ICON_THEME_KEY])).catch((e) => log('icon', e));
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && c[ICON_THEME_KEY]) showIcon(c[ICON_THEME_KEY].newValue).catch((e) => log('icon', e));
  });

  if (!import.meta.env.FIREFOX) initCdp();
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  // The manager's Problems block is the setup page.
  chrome.runtime.onInstalled.addListener((d) => d.reason === 'install' && void chrome.tabs.create({ url: chrome.runtime.getURL('/manager.html') }));
  connect();
});
