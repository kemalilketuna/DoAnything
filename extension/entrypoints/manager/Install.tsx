import { useEffect, useState } from 'react';
import { send } from '~/components/api';
import { Button, ErrorBadge, Icon, ICON, Sites } from '~/components/ui';
import { shownSites } from '../../../shared/matchPattern.ts';
import type { ScriptInfo } from '../../../shared/registry.ts';
import { added, blindUnsafeWindow, EXT_GRANTS, isLocalRequire, loadedUrls, LOCAL_GRANTS, parseHeader, slugify, UNSAFE_WINDOW_NOTE, writeHeader } from '../../../shared/userscript.ts';
import type { Meta } from '../../../shared/userscript.ts';
import { errMsg } from '../../../shared/error.ts';

const MAX = 2 * 1024 * 1024;
const hosts = (urls: string[]) => [...new Set(urls.map((u) => new URL(u).hostname))].join(', ');

// What a script can do, in a person's words. `risk` marks what reaches past the page it runs on.
function abilities(m: Meta): { text: string; risk?: boolean }[] {
  const has = (...g: string[]) => g.some((x) => m.grants.includes(x));
  const out: { text: string; risk?: boolean }[] = [{ text: 'Read and change the pages it runs on' }];
  if (has('xmlhttpRequest', 'xmlHttpRequest', 'download')) {
    const to = m.connects.includes('*') ? 'any site' : m.connects.filter((c) => c !== 'self').join(', ');
    out.push({ text: to ? `Send requests to ${to}, signed in as you` : 'Send requests to the site it runs on', risk: !!to });
  }
  if (has('download')) out.push({ text: 'Save files to your Downloads folder' });
  if (has('getValue', 'setValue', 'deleteValue', 'listValues')) out.push({ text: 'Keep its own data between visits' });
  if (has('openInTab')) out.push({ text: 'Open new tabs' });
  if (has('notification')) out.push({ text: 'Show notifications' });
  if (has('setClipboard')) out.push({ text: 'Copy text to your clipboard' });
  if (has('registerMenuCommand')) out.push({ text: 'Add commands to the DoAnything menu' });
  if (m.requires.length) out.push({ text: `Load code from ${hosts(m.requires)}`, risk: true });
  if (m.resources.length) out.push({ text: `Bundle files from ${hosts(m.resources.map((r) => r.url))}` });
  const unknown = m.grants.filter((g) => !EXT_GRANTS.includes(g) && !LOCAL_GRANTS.includes(g));
  if (blindUnsafeWindow(m)) out.push({ text: UNSAFE_WINDOW_NOTE });
  if (unknown.length) out.push({ text: `Asks for ${unknown.map((g) => 'GM_' + g).join(', ')}, which DoAnything does not have; those parts may not work` });
  return out;
}

type Props = { url: string; scripts: ScriptInfo[]; connected: boolean; onInstalled: (id: string) => void };

export function Install({ url, scripts, connected, onInstalled }: Props) {
  const [got, setGot] = useState<{ code: string; meta: Meta } | { error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      const u = new URL(url);
      // Code fetched over plain http could be changed on the way.
      if (u.protocol !== 'https:') throw new Error('Only https links can be installed.');
      const r = await fetch(u, { credentials: 'omit' });
      if (!r.url.startsWith('https://')) throw new Error('The link redirected to a page that is not https.');
      if (!r.ok) throw new Error(`The link answered HTTP ${r.status}.`);
      const code = await r.text();
      if (code.length > MAX) throw new Error('The file is over 2 MB.');
      const p = parseHeader(code);
      if (!p.ok) throw new Error(`This is not a userscript DoAnything can run: ${p.error}.`);
      // Files in ~/.doanything/lib are for scripts the user writes; one from a link must not read them.
      if (p.meta.requires.some(isLocalRequire)) throw new Error('This script loads files from your lib folder (@require lib/...). Only scripts you write yourself can do that.');
      setGot({ code, meta: p.meta });
    })().catch((e) => setGot({ error: errMsg(e) }));
  }, [url]);

  if (!got) return <p className="text-muted">Loading the script…</p>;
  if ('error' in got) return <ErrorBadge error={got.error} />;

  const { code, meta } = got;
  // The same source installed again is an update of that script.
  const old = scripts.find((s) => {
    const p = parseHeader(s.code);
    return p.ok && [p.meta.downloadURL, p.meta.updateURL].includes(url);
  });
  const oldMeta = old && parseHeader(old.code);
  const before = oldMeta?.ok ? new Set(abilities(oldMeta.meta).map((a) => a.text)) : null;
  const prev = oldMeta?.ok ? oldMeta.meta : null;
  const siteList = (m: Meta) => [...shownSites(m).matches, ...m.excludeMatches.map((x) => `except ${x}`)];
  const newSites = prev ? added(siteList(prev), siteList(meta)) : [];
  const urls = loadedUrls(meta);
  const newUrls = prev ? added(loadedUrls(prev), urls) : [];
  const id = old?.id ?? unique(slugify(meta.name) || 'script', scripts);
  const install = async (startOff = false) => {
    setBusy(true);
    // review: '' drops any verdict the author wrote; a new version is reviewed again.
    const kept = writeHeader(code, { review: '', ...(meta.downloadURL || meta.updateURL ? {} : { downloadURL: url }) });
    const err = await send({ op: 'write', scriptId: id, code: kept, startOff });
    setBusy(false);
    if (err) return setError(err);
    onInstalled(id);
  };

  return (
    <section aria-labelledby="install-h" className="mx-auto flex w-full max-w-[640px] flex-col gap-6">
      <div className="space-y-1.5">
        <h1 id="install-h" className="text-2xl break-words">
          {old ? 'Update' : 'Install'} {meta.name || id}
        </h1>
        <p className="text-sm text-muted">
          {meta.version ? `Version ${meta.version}` : 'No version'}
          {oldMeta?.ok && oldMeta.meta.version ? `, you have ${oldMeta.meta.version}` : ''}. From <span className="measured">{new URL(url).hostname}</span>
        </p>
        {meta.description && <p className="max-w-[60ch] text-ink-2">{meta.description}</p>}
      </div>

      <div className="panel divide-y divide-rule">
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <h2 className="text-sm text-muted">Runs on</h2>
          <Sites matches={shownSites(meta).matches} excludes={meta.excludeMatches} max={Infinity} />
          {newSites.length > 0 && (
            <p className="flex items-start gap-2 text-sm text-ink-2">
              <span className="chip chip--amber shrink-0">New</span>
              <span className="measured min-w-0 break-all">{newSites.join(', ')}</span>
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2 px-4 py-3">
          <h2 className="text-sm text-muted">It can</h2>
          <ul className="flex flex-col gap-2">
            {abilities(meta).map((a) => (
              <li key={a.text} className="flex items-start gap-2.5">
                <Icon d={a.risk ? ICON.alert : ICON.check} className={`mt-1 ${a.risk ? 'text-accent' : 'text-muted'}`} />
                <span className="min-w-0 break-words">{a.text}</span>
                {before && !before.has(a.text) && <span className="chip chip--amber ml-auto shrink-0">New</span>}
              </li>
            ))}
          </ul>
        </div>
        {urls.length > 0 && (
          <div className="flex flex-col gap-1.5 px-4 py-3">
            <h2 className="text-sm text-muted">Files it loads</h2>
            <ul className="flex flex-col gap-1">
              {urls.map((u) => (
                <li key={u} className="measured flex items-start gap-2 text-sm break-all text-ink-2">
                  {u}
                  {newUrls.includes(u) && <span className="chip chip--amber ml-auto shrink-0">New</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <details className="group">
        <summary className="link w-fit cursor-pointer text-sm text-ink-2">View the code</summary>
        <pre className="measured panel mt-2 max-h-[420px] overflow-auto p-4 text-sm whitespace-pre text-ink-2">{code}</pre>
      </details>

      {error && <ErrorBadge error={error} />}
      <div className="flex flex-wrap items-center gap-2">
        {old ? (
          <Button primary disabled={!connected || busy} aria-busy={busy || undefined} onClick={() => install()}>
            Update
          </Button>
        ) : (
          <>
            <Button primary disabled={!connected || busy} aria-busy={busy || undefined} onClick={() => install(true)}>
              Install turned off
            </Button>
            <Button disabled={!connected || busy} onClick={() => install()}>
              Install and turn on
            </Button>
          </>
        )}
        <a href="#/" className="btn btn--quiet">
          Cancel
        </a>
      </div>
      <p className="text-sm text-muted">
        It stays <span className="chip chip--amber">Not reviewed</span> until your coding agent checks it. Ask it: <span className="measured">review the script {id}</span>, then turn it on if the verdict suits you.
      </p>
    </section>
  );
}

const unique = (base: string, scripts: ScriptInfo[]) => {
  let id = base.slice(0, 60);
  for (let n = 2; scripts.some((s) => s.id === id); n++) id = `${base.slice(0, 60)}-${n}`;
  return id;
};
