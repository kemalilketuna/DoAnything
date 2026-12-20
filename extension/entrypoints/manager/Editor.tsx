import { useEffect, useId, useRef, useState } from 'react';
import { send } from '~/components/api';
import { Button, ErrorBadge, Icon, ICON, ReviewChip, Toggle } from '~/components/ui';
import { toPattern } from '../../../shared/matchPattern.ts';
import type { Versions } from '../../../shared/protocol.ts';
import type { ScriptInfo } from '../../../shared/registry.ts';
import { isValidId, parseHeader, slugify, writeHeader } from '../../../shared/userscript.ts';
import { RunsOn } from './RunsOn';

export const TEMPLATE = `// ==UserScript==
// @name        My script
// @description What this script does, in one sentence
// @match       https://example.com/*
// @run-at      document-start
// ==/UserScript==

// \`signal\` aborts when this script is replaced, disabled or removed.
const style = document.createElement('style');
style.textContent = 'body { outline: 2px solid tomato; }';
document.documentElement.append(style);
signal.addEventListener('abort', () => style.remove());
`;

// Untrimmed, so a space typed at the end of the field survives the round trip through the header.
const field = (code: string, k: string) => new RegExp(`^[ \\t]*//[ \\t]*@${k}[ \\t]+(.*?)\\r?$`, 'm').exec(code)?.[1] ?? '';
const hasHeader = (code: string) => /^\s*\/\/ ==UserScript==/m.test(code);

type Props = {
  script: ScriptInfo | null;
  scripts: ScriptInfo[];
  initialSite: string | null;
  connected: boolean;
  onDirty: (d: boolean) => void;
  onSaved: (id: string) => void;
  onDeleted: () => void;
};

// Remounted (key) per script, so draft state never leaks between scripts.
export function Editor({ script, scripts, initialSite, connected, onDirty, onSaved, onDeleted }: Props) {
  const isNew = !script;
  const [start] = useState(() => {
    const site = initialSite ? toPattern(initialSite) : null;
    return script?.code ?? writeHeader(TEMPLATE, { name: '', matches: site ? [site] : [] });
  });
  const [code, setCode] = useState(start);
  const [base, setBase] = useState(start); // disk text the draft started from
  const [typedId, setTypedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<string | null>(null); // a lib/ file's name, or null for the script itself
  const name = field(code, 'name');
  const description = field(code, 'description');
  const id = script?.id ?? typedId ?? slugify(name);
  const dirty = isNew ? code !== start || typedId !== null : code !== script.code;
  // Edits to the script's lib/ files, by name; one is dropped once the disk has its text (after a save, the push).
  const [libs, setLibs] = useState<Record<string, string>>({});
  const files = script?.files;
  const file = files?.find((f) => f.name === tab);
  const libDirty = (n: string) => libs[n] !== undefined && libs[n] !== files?.find((f) => f.name === n)?.code;
  useEffect(() => {
    setLibs((l) => {
      const keep = Object.fromEntries(Object.entries(l).filter(([n, t]) => files?.find((f) => f.name === n)?.code !== t));
      return Object.keys(keep).length === Object.keys(l).length ? l : keep;
    });
  }, [files]);
  const anyDirty = dirty || !!files?.some((f) => libDirty(f.name));
  useEffect(() => onDirty(anyDirty), [anyDirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]); // gone (the script was deleted on disk): nothing is left to discard

  const disk = script?.code;
  // Disk changed (agent edit, or our own save): adopt it unless the draft has other local edits.
  useEffect(() => {
    if (disk === undefined || disk === base) return;
    if (code === base || code === disk) {
      setCode(disk);
      setBase(disk);
    }
  }, [disk, base, code]);
  const stale = disk !== undefined && disk !== base && code !== disk;

  const header = parseHeader(code);
  const taken = isNew && scripts.some((s) => s.id === id);
  const idError = taken ? 'A script with this file name exists.' : isNew && id !== '' && !isValidId(id) ? 'Use a-z, 0-9 and "-"; start with a letter or digit.' : null;
  const canSave = connected && !busy && header.ok && dirty && (isNew ? isValidId(id) && !taken : true);
  // What still stands between a new draft and Save, in the order a person fixes it.
  const missing = isNew && !name ? 'Name the script to save it.' : !header.ok && header.error === 'no @match given' ? 'Add a site to save it.' : null;

  const canSaveTab = file ? connected && !busy && libDirty(file.name) : canSave;
  const save = async () => {
    if (!canSaveTab) return;
    if (file) {
      setBusy(true);
      setError(await send({ op: 'writeFile', scriptId: id, name: file.name, code: libs[file.name]! }));
      setBusy(false);
      return;
    }
    setBusy(true);
    const err = await send({ op: 'write', scriptId: id, code });
    setBusy(false);
    setError(err);
    if (!err && isNew) onSaved(id); // an existing script stays on its route; leave() would clear the dirty flag of unsaved lib/ tabs
  };
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const remove = async () => {
    if (!script || !confirm(`Delete "${script.name}" (${script.id})? This removes the file.`)) return;
    const err = await send({ op: 'remove', scriptId: script.id });
    setError(err);
    if (!err) onDeleted();
  };
  const toggle = async (enabled: boolean) => setError(await send({ op: 'setEnabled', scriptId: script!.id, enabled }));

  const gutter = useRef<HTMLPreElement>(null);
  const text = file ? (libs[file.name] ?? file.code) : code;
  const lines = text.split('\n').length;

  return (
    <section aria-label="Script editor" className="flex min-h-0 flex-1 flex-col gap-5">
      <div className="flex flex-col gap-3">
        <a href="#/" className="link flex w-fit items-center gap-1 text-sm text-muted">
          <Icon d={ICON.back} size={14} />
          Scripts
        </a>
        {script && <ReviewChip code={script.code} note />}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <input
            aria-label="Script name"
            name="name"
            autoComplete="off"
            placeholder="Name this script"
            value={name}
            disabled={!hasHeader(code)}
            onChange={(e) => setCode(writeHeader(code, { name: e.target.value }))}
            className="min-w-0 flex-1 basis-80 rounded-none border-0 border-b border-dashed border-muted bg-transparent px-0 py-1 text-2xl font-medium tracking-[var(--tracking-display)] text-ink placeholder:text-muted hover:border-ink-2 focus-visible:border-solid focus-visible:border-accent focus-visible:outline-none"
          />
          {!isNew && (
            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-ink-2">
              <Toggle checked={script.enabled} label={`Enable ${script.name}`} disabled={!connected} onChange={toggle} />
              <span aria-hidden>{script.enabled ? 'On' : 'Off'}</span>
            </label>
          )}
          <div className="flex items-center gap-2">
            {!isNew && (
              <Button danger disabled={!connected} onClick={remove}>
                Delete
              </Button>
            )}
            <Button primary disabled={!canSaveTab} aria-busy={busy} onClick={save} className="min-w-24">
              {isNew ? 'Create' : 'Save'}
            </Button>
          </div>
        </div>
        {script?.versions && (
          <VersionPicker
            versions={script.versions}
            disabled={!connected || busy}
            locked={dirty}
            onPick={async (version) => {
              setBusy(true);
              setError(await send({ op: 'useVersion', scriptId: script.id, version }));
              setBusy(false);
            }}
          />
        )}
        <div aria-live="polite" className="flex min-h-[1lh] flex-wrap gap-x-5 gap-y-1 text-sm empty:hidden">
          {missing && <p className="text-muted">{missing}</p>}
          {!missing && !header.ok && <p className="text-bad">Header: {header.error}</p>}
          {idError && <p className="text-bad">{idError}</p>}
          {script?.error && <ErrorBadge error={script.error} />}
          {error && (
            <p role="alert" className="text-bad">
              {error}
            </p>
          )}
          {stale && (
            <p className="flex items-center gap-3 text-ink-2">
              Changed on disk.
              <Button
                onClick={() => {
                  setCode(disk!);
                  setBase(disk!);
                }}
              >
                Load latest
              </Button>
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="script-description" className="text-sm text-muted">
          Description
        </label>
        {/* One header line: Enter is refused and the box grows with the text instead of scrolling. */}
        <textarea
          id="script-description"
          name="description"
          rows={2}
          placeholder="What this script does, in one sentence"
          value={description}
          disabled={!hasHeader(code)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.preventDefault()}
          onChange={(e) => setCode(writeHeader(code, { description: e.target.value }))}
          className="input min-h-[calc(2lh+1.25rem)] w-full resize-none py-2.5 [field-sizing:content]"
        />
      </div>

      <RunsOn code={code} setCode={setCode} selfId={script?.id ?? null} scripts={scripts} />

      <div className="panel flex flex-col overflow-hidden border-muted">
        <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-2 border-b border-rule px-4 py-1.5 text-sm text-muted">
          {isNew ? (
            <label className="flex min-w-0 items-center gap-1">
              <span className="mr-2">File</span>
              <input
                name="id"
                autoComplete="off"
                spellCheck={false}
                value={id}
                placeholder="my-script"
                aria-invalid={!!idError}
                onChange={(e) => setTypedId(e.target.value)}
                className="input measured h-8 min-h-8 w-56 text-sm"
              />
              <span className="measured">.user.js</span>
            </label>
          ) : script.files?.length ? (
            <div role="tablist" aria-label="Files" className="flex min-w-0 flex-wrap gap-1">
              {[null, ...script.files.map((f) => f.name)].map((n) => (
                <button type="button" key={n ?? ''} role="tab" aria-selected={(file?.name ?? null) === n} onClick={() => setTab(n)}
                  className={`measured cursor-pointer rounded-chip px-2 py-1 ${(file?.name ?? null) === n ? 'bg-paper-3 text-ink' : 'text-muted hover:text-ink-2'}`}>
                  {n ?? `${id}.user.js`}
                  {(n ? libDirty(n) : dirty) && <span className="text-accent"> •</span>}
                </button>
              ))}
            </div>
          ) : (
            <span className="measured truncate text-ink-2">{id}.user.js</span>
          )}
          <span className="ml-auto flex items-center gap-3">
            {(file ? libDirty(file.name) : dirty && !isNew) && <span className="text-accent">Unsaved</span>}
            {file && <span className="measured">~/.doanything/{file.name}</span>}
            <span>
              <kbd>Cmd</kbd>+<kbd>S</kbd> saves
            </span>
          </span>
        </div>
        <div className="flex bg-paper-3" style={{ height: `calc(${Math.min(Math.max(lines + 3, 16), 48)} * 1.7 * var(--text-sm) + 2rem)` }}>
          <pre ref={gutter} aria-hidden className="measured m-0 overflow-hidden border-r border-rule px-3 py-4 text-right text-sm leading-[1.7] text-muted select-none">
            {Array.from({ length: lines }, (_, i) => i + 1).join('\n')}
          </pre>
          <textarea
            key={file?.name ?? ''}
            aria-label={file ? file.name : 'Script code'}
            spellCheck={false}
            wrap="off"
            value={text}
            onChange={(e) => (file ? setLibs({ ...libs, [file.name]: e.target.value }) : setCode(e.target.value))}
            onScroll={(e) => gutter.current && (gutter.current.scrollTop = e.currentTarget.scrollTop)}
            className="measured flex-1 resize-none border-0 bg-transparent px-4 py-4 text-sm leading-[1.7] text-ink outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          />
        </div>
      </div>
    </section>
  );
}

const made = (v: Versions['list'][number]) => `Made ${v.by ? `by ${v.by} ` : ''}on ${v.at.slice(0, 10)}`;

// Shown only for a script that has versions (an agent makes them on request); picking one runs it, and the editor loads it.
function VersionPicker({ versions, disabled, locked, onPick }: { versions: Versions; disabled: boolean; locked: boolean; onPick: (n: number) => void }) {
  const ids = useId();
  const active = versions.list.find((v) => v.n === versions.active);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <fieldset className="seg flex-wrap" disabled={disabled || locked}>
        <legend className="sr-only">Version that runs</legend>
        {versions.list.map((v) => (
          <span key={v.n} className="contents">
            <input type="radio" name={`${ids}-v`} id={`${ids}-${v.n}`} checked={v.n === versions.active} onChange={() => onPick(v.n)} />
            <label htmlFor={`${ids}-${v.n}`} title={`${v.note ? v.note + '\n' : ''}${made(v)}`}>
              Version <span className="measured ml-1">{v.n}</span>
            </label>
          </span>
        ))}
      </fieldset>
      <p className="min-w-0 text-sm text-muted">
        {locked ? 'Save or discard your edits to switch versions.' : active && (active.note ? <><span className="text-ink-2">{active.note}</span>{active.by && ` by ${active.by}`}</> : made(active))}
      </p>
    </div>
  );
}
