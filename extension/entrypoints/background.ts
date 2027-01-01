import { HOST_NAME } from '../../shared/constants.ts';
import { runsHere } from '../../shared/matchPattern.ts';
import { tabMatches } from '../../shared/page.ts';
import { readCapped } from '../lib/gmfetch.ts';
import { handleActions } from '../lib/actions.ts';
import { handleCapture } from '../lib/capture.ts';
import { dropCaptures, handleCdp, initCdp, setAwake } from '../lib/cdp.ts';
import { handleDevice } from '../lib/device.ts';
import { startRecord, stopRecord } from '../lib/record.ts';
import { hasRecord, initRecorder, startEvents, stopEvents } from '../lib/recorder.ts';
import { createHostLink } from '../lib/hostlink.ts';
import { initGmBridge } from '../lib/gmbridge.ts';
import { handleInspect } from '../lib/inspect.ts';
import { ICON_THEME_KEY, showIcon } from '../lib/icon.ts';
import { ACTION_OPS, capResult, CDP_OPS, EXTENSION_OPS, INSPECT_OPS, limitOpResult } from '../../shared/protocol.ts';
import type { ExtensionRequest, LocateRequest, LocateResult } from '../../shared/protocol.ts';
import { buildState, diffRegs } from '../../shared/registry.ts';
import type { Reg, Status } from '../../shared/registry.ts';
import { abortSnippet, gateCode, headerVersion, isLocalRequire, isNewer, isValidId, parseHeader, updateSource, writeHeader } from '../../shared/userscript.ts';
import { errMsg } from '../../shared/error.ts';
import { RAN_CHECK, unwrapEval, wrapEval } from '../../shared/evalcode.ts';
import { checkNavUrl, NAV_TIMEOUT_ERROR, NAV_TIMEOUT_MS, opened } from '../../shared/page.ts';
import { makeStore } from '../../shared/store.ts';
import { checkUrl, fetchChecked, makeAssets } from '../lib/assets.ts';
import { importFromHost, importSync } from '../lib/import.ts';
import { chromeKv } from '../lib/kv.ts';
import { makeProfile } from '../lib/profile.ts';
import { coalesce, makeSerial } from '../lib/serial.ts';
import { makeSync } from '../lib/sync.ts';
import { readStatus, STATUS_KEY, writeUpdates } from '../lib/status.ts';
import { allowEvent } from '../lib/ratelimit.ts';
import type { Updates } from '../lib/status.ts';
import type { Action } from '../lib/messages.ts';
import { initSiteTheme, trustStorage } from '../lib/sitetheme.ts';

const log = (...a: unknown[]) => console.warn('[da]', ...a);

export default defineBackground(() => {
  trustStorage(); // first, on every service worker start: before any content script can run
  initSiteTheme();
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
  const profile = makeProfile(chromeKv);
  const hello = async () => link.post({ op: 'hello', profile: await profile.read() }); // tells the host which profile it serves
  chrome.identity?.onSignInChanged?.addListener(() => void hello().catch((e) => log('hello', e)));
  const link = createHostLink({
    connect: () => chrome.runtime.connectNative(HOST_NAME),
    lastError: () => chrome.runtime.lastError?.message,
    onUp: () => {
      void patchStatus({ connected: true, lastError: null });
    },
    onOpen: () => {
      void hello().catch((e) => log('hello', e));
      void userScriptsAvailable().then((userScriptsAvailable) => patchStatus({ userScriptsAvailable }));
    },
    onDown: (reason) => {
      dropCaptures();
      void patchStatus({ connected: false, lastError: reason });
    },
    onMessage: onNative,
  });
  const { connect } = link;
  const hostRequest = link.request;

  function answer(id: number, job: Promise<unknown>): void {
    job.then(
      (result) => link.post({ id, ok: true, result }),
      (e) => link.post({ id, ok: false, error: errMsg(e) }),
    );
  }

  function onNative(m: any): boolean {
    // The store is the truth: a (legacy) host push of scripts changes nothing.
    if (m?.op === 'scripts') return true;
    if (m?.op === 'ready') {
      if (m.import) void importOnce().catch((e) => log('import', e));
      return true;
    }
    if (import.meta.env.FIREFOX && m?.op === 'locate') {
      answer(m.id, locate(m as LocateRequest));
    } else if ((EXTENSION_OPS as readonly string[]).includes(m?.op)) {
      answer(m.id, handle(m as ExtensionRequest));
    } else return false;
    return true;
  }

  // ---- scripts: the store (chrome.storage.local) is the truth; apply() makes the registrations match it ----
  const store = makeStore(chromeKv);
  const writes = makeSerial(); // every store write goes through here
  let live: Status['scripts'] | null = null; // what apply() last built; GM calls and the update check read it
  let ready: Promise<unknown> = Promise.resolve(); // the first apply of this worker
  const { tokenFor, listenUserScripts, dropValues, revalidate } = initGmBridge(async () => (await ready, live ?? []), hostRequest, () => link.isOpen);
  const withAssets = makeAssets(chromeKv, () => void apply().catch((e) => log('apply', e)));

  // Sync writes scripts like any other writer (the queue), and applies once when a run has changed any.
  const sync = makeSync({
    kv: chromeKv,
    ownSpace: async () => `profile-${await profile.id()}`,
    store: {
      list: () => store.list(),
      write: (id, code, off, files) => writes(() => store.write(id, code, off, files, true)),
      files: (id) => store.files(id),
      setEnabled: (id, e) => writes(() => store.setEnabled(id, e)),
      remove: (id) => writes(() => store.remove(id)).then(() => dropValues(id)),
    },
  });
  // Never throws; errors are in the status. A sync that changed scripts needs the registrations to follow.
  const syncNow = () => sync.run().finally(() => apply().catch((e) => log('apply', e)));
  const trySync = () => sync.configured().then(async (c) => void (c && (await syncNow().catch(() => {})))).catch((e) => log('sync', e));
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  const syncSoon = () => (clearTimeout(syncTimer), (syncTimer = setTimeout(() => void trySync(), 3000))); // after a store write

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

  const apply = coalesce(applyNow);
  async function applyNow(): Promise<void> {
    const stored = await store.list();
    const libs = new Map<string, Record<string, string>>();
    const files = await Promise.all(
      stored.map(async (f) => {
        const lib = await store.files(f.id);
        libs.set(f.id, lib);
        // Files are fetched only for scripts that are on: installing one turned off (to read it first) downloads nothing.
        return f.enabled ? withAssets(f, lib) : f;
      }),
    );
    const tokens = new Map(await Promise.all(files.map(async (f) => [f.id, await tokenFor(f.id, f.code)] as const)));
    const { regs, infos } = buildState(files, (id) => tokens.get(id)!);
    // The editor gets each script's lib files, also while they cannot be used yet (downloads pending, a script with an error).
    for (const i of infos) {
      const p = parseHeader(i.code);
      const names = p.ok ? p.meta.requires.filter(isLocalRequire) : [];
      if (names.length) i.files = names.flatMap((name) => (libs.get(i.id)?.[name] != null ? [{ name, code: libs.get(i.id)![name]! }] : []));
    }
    live = infos; // before any injection: a script's first GM call must find itself
    await revalidate(infos); // a saved change cuts the old version's value ports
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

  // Gecko: the host's DevTools driver finds a tab by the nonce this leaves in the tab's session state.
  async function locate(req: LocateRequest): Promise<LocateResult> {
    const t = await resolveTab(req.tab);
    const nonce = crypto.randomUUID();
    // A tab restored lazily by session restore (or discarded) has no page yet, so nothing can run in it.
    if (t.discarded) throw new Error(`tab ${t.id} is not loaded yet (restored or discarded); open or reload it first`);
    // Session state, not the page: page script can neither block nor see it. The host reads it over the DevTools server.
    await (chrome as any).sessions.setTabValue(t.id!, 'doanything.locate', nonce);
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
      let onUpd: ((i: number) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const check = () => chrome.tabs.get(id).then((t) => opened(t, req.url) && resolve(), reject);
          onUpd = (i) => i === id && void check();
          chrome.tabs.onUpdated.addListener(onUpd);
          timer = setTimeout(() => reject(new Error(NAV_TIMEOUT_ERROR)), NAV_TIMEOUT_MS);
          void check();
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
    if (req.op === 'ls')
      return (await store.list()).map((s) => ({ id: s.id, enabled: s.enabled, name: /^\s*\/\/\s*@name\s+(.*?)\s*$/m.exec(s.code)?.[1] ?? '', description: /^\s*\/\/\s*@description\s+(.*?)\s*$/m.exec(s.code)?.[1] ?? '' }));
    if (req.op === 'cat') return (await store.read(req.script)).code;
    if (req.op === 'write') return mutate(() => store.write(req.script, req.code, false, req.files));
    if (req.op === 'rm') return mutate(() => store.remove(req.script)).then(() => (dropValues(req.script), null));
    if (req.op === 'enable' || req.op === 'disable') return mutate(() => store.setEnabled(req.script, req.op === 'enable'));
    if (req.op === 'review') return mutate(async () => store.write(req.script, writeHeader((await store.read(req.script)).code, { review: `${req.verdict} ${req.note}` })));
    if (req.op === 'version') {
      if (req.new) {
        const n = req.new;
        return writes(async () => store.newVersion(req.script, n.code, n.note, n.by)).then(async (v) => (await apply().catch((e) => log('apply', e)), v));
      }
      if (req.use !== undefined) return mutate(() => store.useVersion(req.script, req.use!));
      await store.read(req.script);
      return store.versions(req.script);
    }
    if (req.op === 'sync') {
      if (req.action === 'status') return sync.report();
      if (req.action === 'leave') return sync.leave().then(() => sync.report());
      // Within the host's request timeout: a run that takes longer carries on and `da sync status` shows its result.
      const late = new Promise<null>((r) => setTimeout(() => r(null), 8000));
      const spaces = req.action === 'setup' ? await sync.configure(String(req.url), String(req.token), req.space === undefined ? undefined : String(req.space)) : undefined;
      const run = syncNow();
      run.catch(() => {}); // after the race is lost, a failure is only in the status
      const summary = await Promise.race([run, late]);
      return { ...(await sync.report()), summary, ...(spaces ? { spaces } : {}) };
    }
    if (req.op === 'profile') return profile.rename(String(req.name)).then(hello).then(() => null);
    if (req.op === 'status')
      return { browser: import.meta.env.FIREFOX ? 'firefox' : 'chrome', version: chrome.runtime.getManifest().version, userScriptsAvailable: await userScriptsAvailable() };
    if (req.op === 'record' && req.action === 'stop') {
      // by id also when the tab is closed by now; on Zen/Firefox the host adds the requests and the console
      const id = typeof req.tab === 'number' && hasRecord(req.tab) ? req.tab : (await resolveTab(req.tab)).id!;
      return import.meta.env.FIREFOX ? stopEvents(id) : limitOpResult(await stopRecord(id, req.raw));
    }
    const tab = await resolveTab(req.tab);
    if (req.op === 'record') return import.meta.env.FIREFOX ? startEvents(tab) : startRecord(req, tab);
    if (req.op === 'capture' && !import.meta.env.FIREFOX) return handleCapture(req, tab, link.post);
    if (!import.meta.env.FIREFOX && (CDP_OPS as readonly string[]).includes(req.op)) return limitOpResult(await handleCdp(req as Parameters<typeof handleCdp>[0], tab.id!));
    if (req.op === 'close') {
      await chrome.tabs.remove(tab.id!);
      return null;
    }
    if (req.op === 'device') return handleDevice(req, tab);
    if (req.op === 'awake') {
      if (import.meta.env.FIREFOX) throw new Error('da awake works on Chrome only; on Zen/Firefox bring the tab to the front instead');
      return setAwake(tab.id!, !!req.on);
    }
    if (req.op === 'eval') {
      if (!chrome.userScripts?.execute)
        throw new Error(import.meta.env.FIREFOX ? 'user scripts are off: click "Grant permissions" in the DoAnything page (see da doctor)' : 'user scripts are off: turn on "Allow User Scripts" for DoAnything in chrome://extensions (see da doctor)');
      const res = await chrome.userScripts.execute({ target: { tabId: tab.id! }, js: [{ code: wrapEval(req.code) }], injectImmediately: true, ...(req.main ? { world: 'MAIN' as const } : {}) });
      const first = res[0];
      if (!first) throw new Error('no result (frame not available)');
      if (first.error) throw new Error(first.error);
      const target = { tabId: tab.id! };
      const world = req.main ? { world: 'MAIN' as const } : {};
      // Always run the check: it removes the flag. Only a null result needs its answer.
      // The code may have navigated the page away: then there is nothing to check, and the eval still ran.
      const ran = (await chrome.userScripts.execute({ target, js: [{ code: RAN_CHECK }], injectImmediately: true, ...world }).catch(() => []))[0]?.result;
      if (first.result == null && ran === false) throw new Error('SyntaxError: the code did not parse (da eval runs it as a classic script)');
      return capResult(unwrapEval(first.result));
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

  // When the host offers its scripts on disk (to one profile only): take them over, once. Interrupted (link down): not done, tried again.
  let importing: Promise<void> | null = null;
  function importOnce(): Promise<void> {
    return (importing ??= (async () => {
      if (await chromeKv.get('imported')) return;
      const problems = await importFromHost(hostRequest, store, writes);
      await importSync(hostRequest, chromeKv, store);
      for (const p of problems) log('import', p);
      await writes(async () => {
        await chromeKv.set('importProblems', problems); // the manager lists them until dismissed
        await chromeKv.set('imported', true);
      });
      await apply();
    })().finally(() => (importing = null)));
  }

  function reconnect(): Promise<unknown> {
    link.resetBackoff();
    if (!link.isOpen) connect();
    return apply(); // e.g. after "Allow User Scripts" was turned on
  }
  chrome.permissions.onAdded.addListener(() => {
    // shortcut: if the API only shows up after a restart, reload once; unverified, a grant needs the browser's prompt.
    if (!listenUserScripts() && import.meta.env.FIREFOX) return chrome.runtime.reload();
    void reconnect().catch((e) => log('reconnect', e));
  });

  // ---- UI bridge (own extension pages only) ----
  // Coerced again: only our own pages get here, but the message is still data from another context.
  // A store write, then the registrations follow it. A failed apply is not the write's failure: the script's own status shows it.
  const mutate = (fn: () => Promise<unknown>) =>
    writes(fn).then(async () => {
      await apply().catch((e) => log('apply', e));
      syncSoon();
      return null;
    });
  function uiAction(msg: Action): Promise<unknown> | null {
    switch (msg?.op) {
      case 'reconnect': return reconnect();
      case 'write': return mutate(() => store.write(String(msg.scriptId), String(msg.code), msg.startOff === true));
      case 'setEnabled': return mutate(() => store.setEnabled(String(msg.scriptId), !!msg.enabled));
      case 'remove': return mutate(() => store.remove(String(msg.scriptId))).then(() => dropValues(String(msg.scriptId)));
      case 'useVersion': return mutate(() => store.useVersion(String(msg.scriptId), Number(msg.version)));
      case 'writeFile': return mutate(() => store.writeFile(String(msg.scriptId), String(msg.name), String(msg.code)));
      case 'menus': return inWorld(Number(msg.tabId), String(msg.scriptId), 'globalThis.__daMenu?.list() ?? []');
      case 'runMenu': return inWorld(Number(msg.tabId), String(msg.scriptId), `void globalThis.__daMenu?.run(${Number(msg.cmd)})`);
      default:
        msg satisfies never;
        return null;
    }
  }
  chrome.runtime.onMessage.addListener((msg: Action, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    const job = uiAction(msg);
    if (!job) return false;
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
  const offerTimes: number[] = []; // a page can navigate to many .user.js URLs: cap install tabs overall
  chrome.tabs.onUpdated.addListener((tabId, c, tab) => {
    if (c.status === 'complete') return void offered.delete(tabId);
    const url = c.url ?? (c.status === 'loading' ? tab.url : undefined);
    if (!url || !/^https:\/\/[^?#]+\.user\.js([?#]|$)/i.test(url) || offered.has(tabId)) return;
    if (!allowEvent(offerTimes, Date.now())) return void log('install', new Error('too many install tabs, ignoring ' + url.slice(0, 200)));
    offered.add(tabId);
    void chrome.tabs.create({ url: chrome.runtime.getURL('/manager.html#/install?url=' + encodeURIComponent(url)), index: tab.index + 1, openerTabId: tabId, active: false });
  });

  // Once a day: note newer versions in storage ("updates"). Never applied here: a person reviews each one on the install page.
  async function checkUpdates(): Promise<void> {
    const updates: Updates = {};
    for (const s of await store.list()) {
      const p = parseHeader(s.code);
      if (!p.ok) continue;
      const src = updateSource(p.meta);
      if (!src) continue;
      const { check, code } = src;
      try {
        checkUrl(code); // a local or LAN address is skipped for this script only
        const v = headerVersion(await readCapped(await fetchChecked(check), 200_000));
        if (v && isNewer(v, p.meta.version)) updates[s.id] = { version: v, url: code };
      } catch (e) {
        log('update', s.id, e); // offline, moved or refused: try again tomorrow
      }
    }
    await writeUpdates(updates);
  }
  chrome.alarms.onAlarm.addListener((a) => a.name === 'updates' && void checkUpdates());
  void chrome.alarms.get('updates').then((a) => void (a ?? chrome.alarms.create('updates', { delayInMinutes: 1, periodInMinutes: 24 * 60 })));

  // Sync every minute (and at start); also 3 s after a script write, and on `da sync`.
  chrome.alarms.onAlarm.addListener((a) => a.name === 'sync' && void trySync());
  void chrome.alarms.get('sync').then((a) => void (a ?? chrome.alarms.create('sync', { delayInMinutes: 0.5, periodInMinutes: 1 })));
  void trySync();

  // setIcon does not outlive the browser session: set it again from the saved theme on every start.
  void chrome.storage.local.get(ICON_THEME_KEY).then((r) => showIcon(r[ICON_THEME_KEY])).catch((e) => log('icon', e));
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && c[ICON_THEME_KEY]) showIcon(c[ICON_THEME_KEY].newValue).catch((e) => log('icon', e));
  });

  ready = apply().catch((e) => log('apply', e));
  initRecorder();
  if (!import.meta.env.FIREFOX) initCdp();
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  // The manager's Problems block is the setup page.
  chrome.runtime.onInstalled.addListener((d) => d.reason === 'install' && void chrome.tabs.create({ url: chrome.runtime.getURL('/manager.html') }));
  connect();
});
