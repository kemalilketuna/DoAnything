import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '~/assets/tailwind.css';
import { send, useStatus, useUpdates } from '~/components/api';
import { Brand, Button, Connection, ErrorBadge, Icon, ICON, Problems, ReviewChip, Sites, SiteIcon, ThemeToggle, Toggle } from '~/components/ui';
import { isEverySite, isValidPattern, noRegexes, runsOn, shownSites, siteLabel, toPattern } from '../../../shared/matchPattern.ts';
import type { ScriptInfo } from '../../../shared/registry.ts';
import { SITE_URL } from '../../../shared/constants.ts';
import { headerVersion, isNewer, readSites, writeHeader } from '../../../shared/userscript.ts';
import { Editor } from './Editor';
import { Install } from './Install';

const DOCS = `${SITE_URL}/docs/`;

// Scripts the one-time import from disk could not take over; the background keeps the list until the user dismisses it.
function ImportNote() {
  const [problems, setProblems] = useState<string[]>([]);
  useEffect(() => {
    void chrome.storage.local.get('importProblems').then((r) => setProblems(Array.isArray(r.importProblems) ? r.importProblems : []));
  }, []);
  if (!problems.length) return null;
  return (
    <div role="status" className="rounded-card border border-rule bg-paper-2 p-4 text-sm">
      <p className="font-medium">Some scripts on disk were not imported:</p>
      <ul className="mt-1 list-disc pl-5 text-muted">
        {problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <Button quiet className="mt-2" onClick={() => void chrome.storage.local.remove('importProblems').then(() => setProblems([]))}>
        Dismiss
      </Button>
    </div>
  );
}

// Routes live in the hash: #/ (scripts, ?q=), #/sites, #/s/<id>, #/new?site=<host>, #/install?url=<userscript URL>.
function parse(hash: string) {
  const [path = '', q = ''] = hash.replace(/^#\/?/, '').split('?');
  const params = new URLSearchParams(q);
  if (path === 'sites') return { view: 'sites' as const, params };
  if (path === 'new') return { view: 'new' as const, params };
  if (path === 'install') return { view: 'install' as const, params };
  if (path.startsWith('s/')) return { view: 'script' as const, id: decodeURIComponent(path.slice(2)), params };
  return { view: 'scripts' as const, params };
}
const href = (r: string) => '#/' + r;

function App() {
  const status = useStatus();
  const [hash, setHash] = useState(location.hash);
  const [actionError, setActionError] = useState<string | null>(null);
  const dirty = useRef(false);
  const onDirty = useCallback((d: boolean) => void (dirty.current = d), []);
  const current = useRef(location.hash);
  const justSaved = useRef<string | null>(null); // it is stored; the list this page shows has not caught up yet

  useEffect(() => {
    const on = () => {
      if (location.hash === current.current) return;
      if (dirty.current && !confirm('Discard unsaved changes?')) return void history.replaceState(null, '', current.current || '#/');
      dirty.current = false;
      current.current = location.hash;
      setHash(location.hash);
      setActionError(null);
      scrollTo(0, 0);
    };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  // Navigation after a save or delete skips the unsaved-changes question.
  const leave = (to: string) => {
    dirty.current = false;
    location.hash = to;
  };
  if (!status) return null;

  const route = parse(hash);
  const scripts = status.scripts;
  const toggle = async (s: ScriptInfo, enabled: boolean) => setActionError(await send({ op: 'setEnabled', scriptId: s.id, enabled }));
  const listView = route.view === 'scripts' || route.view === 'sites';
  const script = route.view === 'script' ? (scripts.find((s) => s.id === route.id) ?? null) : null;
  if (script && justSaved.current === script.id) justSaved.current = null; // the list caught up: a later delete shows "gone"

  return (
    <div className="flex min-h-screen flex-col text-ink">
      <header className="sticky top-0 z-10 border-b border-rule bg-paper">
        <div className="mx-auto flex h-14 max-w-[1280px] items-center gap-3 px-4 sm:gap-6 sm:px-6">
          <a href={href('')} aria-label="DoAnything, all scripts" className="no-underline hover:text-ink">
            <Brand compact />
          </a>
          <nav aria-label="Views" className="flex h-full items-stretch gap-4 sm:gap-5">
            <a href={href('')} className="tab" aria-current={route.view === 'scripts' || route.view === 'script' ? 'page' : undefined}>
              Scripts <span className="measured text-muted">{scripts.length}</span>
            </a>
            <a href={href('sites')} className="tab" aria-current={route.view === 'sites' ? 'page' : undefined}>
              Sites
            </a>
          </nav>
          <span className="flex-1" />
          <span className="hidden sm:block">
            <Connection connected={status.connected} />
          </span>
          {route.view !== 'new' && (
            <a href={href('new')} className={`btn ${listView ? 'btn--primary' : ''}`}>
              <Icon d={ICON.plus} />
              <span className="sr-only sm:not-sr-only">New script</span>
            </a>
          )}
          <span className="sm:-mr-2">
            <ThemeToggle />
          </span>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-5 px-4 py-6 sm:px-6">
        {!status.userScriptsAvailable && <Problems status={status} />}
        <ImportNote />
        {actionError && (
          <p role="alert" className="text-sm text-bad">
            {actionError}
          </p>
        )}
        {route.view === 'install' && (
          <Install
            key={route.params.get('url') ?? ''}
            url={route.params.get('url') ?? ''}
            scripts={scripts}
            canEdit={status.userScriptsAvailable}
            onInstalled={(id) => {
              justSaved.current = id;
              leave(href('s/' + encodeURIComponent(id)));
            }}
          />
        )}
        {route.view === 'scripts' && <ScriptList scripts={scripts} canEdit={status.userScriptsAvailable} toggle={toggle} q={route.params.get('q') ?? ''} />}
        {route.view === 'sites' && <SiteList scripts={scripts} canEdit={status.userScriptsAvailable} toggle={toggle} skip={async (s, p) => setActionError(await send({ op: 'write', scriptId: s.id, code: writeHeader(s.code, { excludes: [...readSites(s.code)!.excludes, p] }) }))} />}
        {(route.view === 'new' || route.view === 'script') &&
          (route.view === 'script' && !script ? (
            route.id === justSaved.current ? null : (
            <Empty title="This script is gone" body="It was deleted.">
              <a href={href('')} className="btn">
                All scripts
              </a>
            </Empty>
            )
          ) : (
            <Editor
              key={route.view === 'new' ? 'new:' + (route.params.get('site') ?? '') : script!.id}
              script={script}
              scripts={scripts}
              initialSite={route.params.get('site')}
              canEdit={status.userScriptsAvailable}
              onDirty={onDirty}
              onSaved={(id) => {
                justSaved.current = id;
                leave(href('s/' + encodeURIComponent(id)));
              }}
              onDeleted={() => leave(href(''))}
            />
          ))}
      </div>

      <footer>
        <div className="mx-auto flex h-12 max-w-[1280px] items-center justify-end px-4 text-sm sm:px-6">
          <a href={DOCS} target="_blank" rel="noreferrer" className="link text-muted">
            Docs
          </a>
        </div>
      </footer>
    </div>
  );
}

function Empty({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="panel flex flex-col items-start gap-3 px-6 py-10">
      <h2 className="text-lg">{title}</h2>
      <p className="max-w-[56ch] text-muted">{body}</p>
      {children}
    </div>
  );
}

const th = 'px-4 py-2.5 text-left text-sm font-medium whitespace-nowrap text-muted';
const scriptHref = (s: ScriptInfo) => href('s/' + encodeURIComponent(s.id));

function ScriptList({ scripts, canEdit, toggle, q }: { scripts: ScriptInfo[]; canEdit: boolean; toggle: (s: ScriptInfo, v: boolean) => void; q: string }) {
  const [query, setQuery] = useState(q);
  const updates = useUpdates();
  const needle = query.trim().toLowerCase();
  const site = needle.includes('.') ? toPattern(needle) : null;
  const shown = needle ? scripts.filter((s) => s.name.toLowerCase().includes(needle) || s.description?.toLowerCase().includes(needle) || s.id.includes(needle) || (site && runsOn(noRegexes(shownSites(s)), site))) : scripts;
  const filter = (v: string) => {
    setQuery(v);
    history.replaceState(null, '', href(v ? '?q=' + encodeURIComponent(v) : ''));
  };

  return (
    <section aria-labelledby="scripts-h" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h1 id="scripts-h" className="text-2xl">
            Scripts
          </h1>
          <p className="text-sm text-muted">Each one runs on the sites it names. Type a site to see what runs there.</p>
        </div>
        <input type="search" aria-label="Filter by name or site" placeholder="Filter by name or site" value={query} onChange={(e) => filter(e.target.value)} className="input w-full sm:w-72" />
      </div>
      {scripts.length === 0 ? (
        <Empty title="No scripts yet" body={'Ask your agent "on this site, I want …", or write one yourself. Agents can also add scripts with da.'} />
      ) : shown.length === 0 ? (
        <Empty title={`Nothing matches "${query}"`} body={site ? 'No script runs on that site.' : 'Try a script name or a site such as news.example.com.'} />
      ) : (
        <div className="panel overflow-hidden">
          <table className="w-full border-collapse">
            <thead className="border-b border-rule">
              <tr>
                <th className={`${th} w-16`}>On</th>
                <th className={th}>Script</th>
                <th className={`${th} hidden md:table-cell`}>Runs on</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id} className="row border-b border-rule bg-paper last:border-b-0">
                  <td className="px-4 py-3 align-top">
                    <span className="block pt-0.5">
                      <Toggle checked={s.enabled} label={`Enable ${s.name}`} disabled={!canEdit} onChange={(v) => toggle(s, v)} />
                    </span>
                  </td>
                  <td className="min-w-0 px-4 py-3 align-top">
                    <a href={scriptHref(s)} className={`link block font-medium ${s.enabled ? '' : 'text-muted'}`}>
                      {s.name}
                    </a>
                    <span className="measured block truncate text-sm text-muted">{s.id}.user.js</span>
                    <ReviewChip code={s.code} className="mt-1" />
                    {/* a notice the installed code already caught up with is stale: the daily check rewrites them all */}
                    {updates[s.id] && isNewer(updates[s.id]!.version, headerVersion(s.code)) && (
                      <a href={href('install?url=' + encodeURIComponent(updates[s.id]!.url))} className="link mt-1 block w-fit text-sm text-accent">
                        Review version {updates[s.id]!.version}
                      </a>
                    )}
                    <span className="mt-1 block md:hidden">
                      <Sites matches={shownSites(s).matches} excludes={s.excludeMatches} />
                    </span>
                    {s.error && (
                      <span className="mt-1.5 block">
                        <ErrorBadge error={s.error} />
                      </span>
                    )}
                  </td>
                  <td className="hidden px-4 py-3 align-top md:table-cell">
                    <Sites matches={shownSites(s).matches} excludes={s.excludeMatches} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// Every site a script names, with every script that runs there, so two scripts fighting over one page show up side by side.
function SiteList({ scripts, canEdit, toggle, skip }: { scripts: ScriptInfo[]; canEdit: boolean; toggle: (s: ScriptInfo, v: boolean) => void; skip: (s: ScriptInfo, site: string) => void }) {
  const bySite = new Map<string, string>();
  // shownSites: an @include-only script's matches are a stand-in *://*/*; its globs are where it runs (regexes name no site)
  for (const s of scripts) for (const m of shownSites(s).matches.filter(isValidPattern)) if (!bySite.has(siteLabel(m))) bySite.set(siteLabel(m), m);
  const rows = [...bySite]
    .sort(([a, pa], [b, pb]) => +isEverySite(pb) - +isEverySite(pa) || a.localeCompare(b))
    .map(([label, p]) => ({ label, p, list: scripts.filter((s) => (isEverySite(p) ? shownSites(s).matches.some(isEverySite) : runsOn(noRegexes(shownSites(s)), p))) }));

  return (
    <section aria-labelledby="sites-h" className="flex flex-col gap-4">
      <div className="space-y-1">
        <h1 id="sites-h" className="text-2xl">
          Sites
        </h1>
        <p className="text-sm text-muted">Every site your scripts name. Where two are on together, they may undo each other: skip one there. A switch turns its script on or off everywhere.</p>
      </div>
      {rows.length === 0 ? (
        <Empty title="No sites yet" body="A site shows up here once a script names it in its Runs on list." />
      ) : (
        <div className="panel overflow-hidden">
          <table className="w-full border-collapse">
            <thead className="hidden border-b border-rule sm:table-header-group">
              <tr>
                <th className={`${th} w-[34%]`}>Site</th>
                <th className={th}>Scripts that run there</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ label, p, list }) => {
                const on = list.filter((s) => s.enabled).length;
                return (
                  <tr key={label} className="block border-b border-rule bg-paper align-top last:border-b-0 sm:table-row">
                    <td className="block px-4 pt-3.5 sm:table-cell sm:pb-3.5">
                      <span className="flex items-center gap-2">
                        <SiteIcon p={p} />
                        <span className="measured min-w-0 truncate">{label}</span>
                      </span>
                      {on > 1 && <span className="chip chip--amber mt-2">{on} on together</span>}
                    </td>
                    <td className="block px-4 pb-2 sm:table-cell sm:pt-2">
                      <ul>
                        {list.map((s) => (
                          <li key={s.id} className="flex items-center gap-3 py-1.5">
                            <Toggle checked={s.enabled} label={`Enable ${s.name} everywhere`} disabled={!canEdit} onChange={(v) => toggle(s, v)} />
                            <a href={scriptHref(s)} className={`link min-w-0 flex-1 truncate ${s.enabled ? '' : 'text-muted'}`}>
                              {s.name}
                            </a>
                            {!isEverySite(p) && (shownSites(s).matches.length > 1 || shownSites(s).matches.some(isEverySite)) && (
                              <Button quiet disabled={!canEdit} onClick={() => skip(s, p)} aria-label={`Skip ${label} for ${s.name}`}>
                                Skip here
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
