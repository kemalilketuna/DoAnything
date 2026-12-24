import test from 'node:test';
import assert from 'node:assert/strict';
import { CONSOLE_TEXT_MAX, createConsoleLog, formatConsoleEntry, redactText, toConsoleEntry } from './consolelog.ts';

const frame = { functionName: 'f', url: 'https://a.com/app.js', lineNumber: 41, columnNumber: 2 };

test('consoleAPICalled with primitives and previews', () => {
  const e = toConsoleEntry('Runtime.consoleAPICalled', {
    type: 'warning', executionContextId: 1, timestamp: 1, stackTrace: { callFrames: [frame] },
    args: [
      { type: 'string', value: 'got' },
      { type: 'number', value: 3, description: '3' },
      { type: 'object', subtype: 'array', className: 'Array', description: 'Array(3)', preview: { type: 'object', subtype: 'array', description: 'Array(3)', overflow: true, properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'string', value: 'a' }] } },
      { type: 'object', className: 'Object', description: 'Object', preview: { type: 'object', description: 'Object', overflow: false, properties: [{ name: 'k', type: 'string', value: 'v' }, { name: 'n', type: 'object', subtype: 'null', value: 'null' }, { name: 'o', type: 'object', value: 'Object' }] } },
      { type: 'undefined' },
    ],
  })!;
  assert.equal(formatConsoleEntry(e), 'warn  got 3 Array(3) [1, "a", …] {k: "v", n: null, o: Object} undefined  (https://a.com/app.js:42)');
});

test('uncaught exception and Log.entryAdded', () => {
  const ex = toConsoleEntry('Runtime.exceptionThrown', {
    timestamp: 1,
    exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 4, columnNumber: 0, url: 'https://a.com/x.js', exception: { type: 'object', subtype: 'error', className: 'TypeError', description: 'TypeError: x is not a function\n    at f (x.js:5:1)' } },
  })!;
  assert.equal(ex.level, 'error');
  assert.equal(formatConsoleEntry(ex), 'error  Uncaught TypeError: x is not a function\n    at f (x.js:5:1)  (https://a.com/x.js:5)');
  const bare = toConsoleEntry('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught SyntaxError', lineNumber: 0, url: 'u' } })!;
  assert.equal(bare.text, 'Uncaught SyntaxError');
  const log = toConsoleEntry('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'https://a.com/m.png', lineNumber: 0 } })!;
  assert.equal(formatConsoleEntry(log), 'error  Failed to load resource: 404  (https://a.com/m.png:1)');
  assert.equal(toConsoleEntry('Network.x', {}), null);
});

test('console.error keeps its call chain (5 frames, async parents too), other levels do not', () => {
  const at = (functionName: string, columnNumber: number) => ({ ...frame, functionName, columnNumber });
  const stackTrace = { callFrames: [at('inner', 1), at('', 2)], parent: { description: 'setTimeout', callFrames: [at('a', 3), at('b', 4), at('c', 5), at('d', 6)] } };
  const args = [{ type: 'string', value: 'bad' }];
  const e = toConsoleEntry('Runtime.consoleAPICalled', { type: 'error', args, stackTrace })!;
  assert.equal(formatConsoleEntry(e), ['error  bad  (https://a.com/app.js:42)', ...['inner https://a.com/app.js:42:2', '(anonymous) https://a.com/app.js:42:3', '-- setTimeout --', 'a https://a.com/app.js:42:4', 'b https://a.com/app.js:42:5', 'c https://a.com/app.js:42:6'].map((l) => `    ${l}`)].join('\n'));
  assert.equal(formatConsoleEntry(toConsoleEntry('Runtime.consoleAPICalled', { type: 'log', args, stackTrace })!), 'log  bad  (https://a.com/app.js:42)');
});

test('console ring evicts oldest and clears', () => {
  const c = createConsoleLog(2);
  for (const v of ['a', 'b', 'c']) c.handle('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: v }] });
  assert.deepEqual(c.entries().map((e) => e.text), ['b', 'c']);
  c.clear();
  assert.equal(c.entries().length, 0);
});

test('a huge console entry is cut', () => {
  const con = createConsoleLog();
  con.handle('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'x'.repeat(CONSOLE_TEXT_MAX + 5) }] });
  const t = con.entries()[0]!.text;
  assert.ok(t.length < CONSOLE_TEXT_MAX + 30 && t.endsWith(`… (${CONSOLE_TEXT_MAX + 5} chars)`));
});

test('console entry url redacts secret params unless raw', () => {
  const e = { level: 'log', text: 'x', url: 'https://a.com/a.js?token=abc', line: 1 };
  assert.equal(formatConsoleEntry(e), 'log  x  (https://a.com/a.js?token=<redacted 3 chars>:1)');
  assert.equal(formatConsoleEntry(e, true), 'log  x  (https://a.com/a.js?token=abc:1)');
});

test('URLs inside message text and stack lines are redacted, punctuation and other text kept', () => {
  const f = (text: string, raw?: boolean) => formatConsoleEntry({ level: 'error', text }, raw);
  assert.equal(f('fetch failed https://x/?token=abc)'), 'error  fetch failed https://x/?token=<redacted 3 chars>)');
  assert.equal(f('see "https://x/a?code=1&b=2", then \'http://y/?sig=z\'.'), 'error  see "https://x/a?code=<redacted 1 chars>&b=2", then \'http://y/?sig=<redacted 1 chars>\'.');
  assert.equal(f('Error: x\n    at f (https://x/a.js?key=abc:5:1)'), 'error  Error: x\n    at f (https://x/a.js?key=<redacted 7 chars>)');
  assert.equal(f('plain text, no url. (ok)'), 'error  plain text, no url. (ok)');
  assert.equal(f('open https://x/a?page=2.'), 'error  open https://x/a?page=2.');
  assert.equal(f('fetch failed https://x/?token=abc)', true), 'error  fetch failed https://x/?token=abc)');
});

test('redactText: any scheme and scheme-less URLs, trailing punctuation kept', () => {
  assert.equal(redactText('x wss://h/p?token=abc, y'), 'x wss://h/p?token=<redacted 3 chars>, y');
  assert.equal(redactText('ftp://u:p@h/f?key=k.'), 'ftp://<redacted>@h/f?key=<redacted 1 chars>.');
  assert.equal(redactText('see //h/p?secret=abc)'), 'see //h/p?secret=<redacted 3 chars>)');
  assert.equal(redactText('app://h/p?sid=1'), 'app://h/p?sid=<redacted 1 chars>');
  assert.equal(redactText('a//b?page=1 c'), 'a//b?page=1 c'); // not a URL (word before //)
});

test('console text masks secret key=value and "key":"value" unless raw', () => {
  const e = { level: 'log', text: 'sent {"apiKey":"abc"} and password=hunter2 page=2' } as never;
  const t = formatConsoleEntry(e);
  assert.doesNotMatch(t, /abc|hunter2/);
  assert.match(t, /page=2/);
  assert.match(formatConsoleEntry(e, true), /hunter2/);
});

test('console entry url is capped', () => {
  const con = createConsoleLog();
  con.handle('Log.entryAdded', { entry: { level: 'info', text: 'x', url: 'https://a.com/' + 'y'.repeat(100_000), lineNumber: 1 } });
  assert.match(con.entries()[0].url!, /… \(\d+ chars\)$/);
  assert.ok(con.entries()[0].url!.length < 8300);
});
