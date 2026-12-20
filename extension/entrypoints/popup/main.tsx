import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '~/assets/tailwind.css';
import { request, send, useStatus } from '~/components/api';
import { Brand, Button, Connection, ErrorBadge, Icon, ICON, Problems, Sites, ThemeToggle, Toggle } from '~/components/ui';
import { noRegexes, runsHere, shownSites } from '../../../shared/matchPattern.ts';
import type { ScriptInfo } from '../../../shared/registry.ts';
import { readSites, writeHeader } from '../../../shared/userscript.ts';

function Action({ icon, label, hint, busy, ...p }: { icon: string; label: string; hint?: string; busy?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-busy={busy || undefined} className="act" {...p}>
      <span className="flex w-9 shrink-0 justify-center pt-0.5">
        <Icon d={icon} />
      </span>
      <span className="min-w-0 text-sm">
        <span className="block">{label}</span>
        {hint && <span className="block text-muted">{hint}</span>}
      </span>
    </button>
  );
}

const openManager = (hash = '') => chrome.tabs.create({ url: chrome.runtime.getURL('/manager.html') + hash });

function App() {
  const status = useStatus();
  const [tab, setTab] = useState<{ id: number | null; url: string | null; icon: string | null }>({ id: null, url: null, icon: null });
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => setTab({ id: t?.id ?? null, url: t?.url ?? null, icon: t?.favIconUrl ?? null }));
  }, []);
  // The opened script's GM_registerMenuCommand entries, read from its world in this tab.
  const [menus, setMenus] = useState<[number, string][]>([]);
  const menuScript = status?.scripts.find((x) => x.id === open && x.grants?.includes('registerMenuCommand'))?.id;
  useEffect(() => {
    setMenus([]);
    if (!menuScript || tab.id == null) return;
    let alive = true; // a slow answer for the script opened before must not show under this one
    request<[number, string][]>({ op: 'menus', tabId: tab.id, scriptId: menuScript }).then((m) => alive && setMenus(m), () => {});
    return () => void (alive = false);
  }, [menuScript, tab.id]);
  if (!status) return null;

  const url = tab.url;
  let hostname: string | null = null;
  try {
    const u = url ? new URL(url) : null;
    hostname = u && /^https?:$/.test(u.protocol) ? u.hostname : null;
  } catch {}
  const site = hostname ? `*://${hostname}/*` : null;
  const here = url ? status.scripts.filter((s) => runsHere(noRegexes(s), url)) : [];
  const on = here.filter((s) => s.enabled).length;

  const act = async (id: string, p: Promise<string | null>) => {
    setBusy(id);
    setActionError(await p);
    setBusy(null);
  };
  const toggle = (s: ScriptInfo, enabled: boolean) => act(s.id, send({ op: 'setEnabled', scriptId: s.id, enabled }));
  const scope = (s: ScriptInfo, only: boolean) => {
    const cur = readSites(s.code)!;
    const patch = only ? { matches: [site!], excludes: [] } : { excludes: [...cur.excludes, site!] };
    return act(s.id, send({ op: 'write', scriptId: s.id, code: writeHeader(s.code, patch) }));
  };

  return (
    <main className="flex w-[360px] flex-col text-ink">
      <header className="flex h-12 items-center gap-3 border-b border-rule px-4">
        <Brand />
        <span className="ml-auto">
          <Connection connected={status.connected} />
        </span>
        <span className="-mr-2">
          <ThemeToggle />
        </span>
      </header>
      {!status.userScriptsAvailable && (
        <div className="flex flex-col gap-2 p-3">
          <Problems status={status} />
        </div>
      )}

      <section aria-labelledby="site" className="flex flex-col gap-1 px-4 pt-5 pb-4">
        <div className="flex items-center gap-2.5">
          {tab.icon && hostname ? <img src={tab.icon} alt="" width={20} height={20} className="size-5 shrink-0 rounded-chip" /> : <Icon d={ICON.globe} size={20} className="text-muted" />}
          <h1 id="site" className={`min-w-0 truncate text-xl ${hostname ? 'measured tracking-[-0.02em]' : ''}`}>
            {hostname?.replace(/^www\./, '') ?? 'No website'}
          </h1>
        </div>
        <p className="text-sm text-muted">
          {!hostname
            ? 'Scripts only run on web pages.'
            : here.length === 0
              ? 'No script runs on this site.'
              : `${here.length} ${here.length === 1 ? 'script matches' : 'scripts match'} this page, ${on} on`}
        </p>
        {on > 1 && (
          <p className="mt-1 flex items-start gap-2 text-sm text-ink-2">
            <Icon d={ICON.layers} className="mt-0.5 text-accent" />
            {on} are on together here. If they clash, open one below and choose Only on this site or Not on this site.
          </p>
        )}
      </section>

      {here.length > 0 && (
        <ul aria-label="Scripts on this page" className="border-y border-rule">
          {here.map((s) => {
            const expanded = open === s.id;
            // writeHeader rewrites only @match/@exclude-match: with @include lines kept, "Only on this site" would widen the script, not narrow it
            const included = !!(s.includeGlobs?.length || s.includeRegexes?.length);
            const onlyHere = s.matches.length === 1 && s.matches[0] === site && s.excludeMatches.length === 0 && !included;
            return (
              <li key={s.id} className="border-b border-rule last:border-b-0">
                <div className="row flex items-start gap-3 px-4 py-3">
                  <span className="pt-0.5">
                    <Toggle checked={s.enabled} label={`Enable ${s.name}`} disabled={!status.userScriptsAvailable || busy === s.id} onChange={(v) => toggle(s, v)} />
                  </span>
                  <button type="button" aria-expanded={expanded} aria-controls={`act-${s.id}`} onClick={() => setOpen(expanded ? null : s.id)} className="link flex min-w-0 flex-1 items-start gap-2">
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className={`block truncate font-medium ${s.enabled ? '' : 'text-muted'}`}>{s.name}</span>
                      <Sites matches={shownSites(s).matches} excludes={s.excludeMatches} max={2} />
                    </span>
                    <Icon d={ICON.chevron} className={`mt-1 text-muted transition-transform duration-[var(--dur-short)] ${expanded ? 'rotate-180' : ''}`} />
                  </button>
                </div>
                {s.error && (
                  <div className="-mt-1 px-4 pb-3 pl-[64px]">
                    <ErrorBadge error={s.error} />
                  </div>
                )}
                {expanded && (
                  <div id={`act-${s.id}`} role="group" aria-label={`${s.name} actions`} className="border-t border-rule bg-paper-3 py-1">
                    {menus.map(([cmd, name]) => (
                      <Action key={cmd} icon={ICON.play} label={name} onClick={() => request({ op: 'runMenu', tabId: tab.id!, scriptId: s.id, cmd }).then(() => close(), () => {})} />
                    ))}
                    {menus.length > 0 && <hr className="mx-4 my-1 border-rule" />}
                    {!onlyHere && site && (
                      <>
                        {!included && <Action icon={ICON.target} label="Only on this site" hint="Drops its other sites" busy={busy === s.id} disabled={!status.userScriptsAvailable || busy === s.id} onClick={() => scope(s, true)} />}
                        <Action icon={ICON.ban} label="Not on this site" hint="Skips this site, keeps the rest" busy={busy === s.id} disabled={!status.userScriptsAvailable || busy === s.id} onClick={() => scope(s, false)} />
                      </>
                    )}
                    <Action icon={ICON.code} label="Edit code" hint="Opens the script page" onClick={() => openManager('#/s/' + encodeURIComponent(s.id))} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {actionError && (
        <p role="alert" className="px-4 pt-3 text-sm text-bad">
          {actionError}
        </p>
      )}
      <footer className="flex gap-2 p-4">
        {hostname && (
          <Button primary={here.length === 0} disabled={!status.userScriptsAvailable} className="flex-1" onClick={() => openManager('#/new?site=' + encodeURIComponent(hostname!))}>
            <Icon d={ICON.plus} />
            New script for this site
          </Button>
        )}
        <Button primary={here.length > 0 || !hostname} className={hostname ? '' : 'flex-1'} onClick={() => openManager()}>
          All scripts
        </Button>
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
