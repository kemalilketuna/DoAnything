import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CHROME_REG_KEY,
  EDGE_REG_KEY,
  MOZILLA_REG_KEY,
  createMemoryRegistry,
  createRegExeRegistry,
  parseRegQuery,
} from './winreg.ts';

test('parseRegQuery parses English, localized, and space-containing paths', () => {
  const en = [
    '',
    'HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.doanything.host',
    '    (Default)    REG_SZ    C:\\Users\\Jane Doe\\.doanything\\manifests\\com.doanything.host.chrome.json',
    '',
  ].join('\r\n');
  assert.equal(
    parseRegQuery(en),
    'C:\\Users\\Jane Doe\\.doanything\\manifests\\com.doanything.host.chrome.json',
  );

  // German "(Standard)"
  const de = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.doanything.host\r\n    (Standard)    REG_SZ    C:\\Program Files\\My App\\host.json   \r\n';
  assert.equal(parseRegQuery(de), 'C:\\Program Files\\My App\\host.json');

  // French "(par défaut)" (contains a space in the localized name)
  const fr = '\nHKEY_CURRENT_USER\\Software\\Mozilla\\NativeMessagingHosts\\com.doanything.host\n    (par défaut)    REG_SZ    C:\\Users\\Élodie Martin\\.doanything\\manifests\\gecko.json\n';
  assert.equal(parseRegQuery(fr), 'C:\\Users\\Élodie Martin\\.doanything\\manifests\\gecko.json');

  // Turkish "(Varsayılan)" and Japanese "(既定)" and REG_EXPAND_SZ
  assert.equal(parseRegQuery('    (Varsayılan)    REG_SZ    C:\\a b\\c.json\r\n'), 'C:\\a b\\c.json');
  assert.equal(parseRegQuery('    (既定)    REG_EXPAND_SZ    %USERPROFILE%\\.doanything\\m.json\r\n'), '%USERPROFILE%\\.doanything\\m.json');

  // Header only / empty value
  assert.equal(parseRegQuery('HKEY_CURRENT_USER\\Software\\Foo\r\n'), undefined);
  assert.equal(parseRegQuery('    (Default)    REG_SZ    \r\n'), undefined);
  assert.equal(parseRegQuery(''), undefined);
});

test('createRegExeRegistry passes exact reg.exe args and handles missing keys', () => {
  const calls: string[][] = [];
  const store = new Map<string, string>();
  const reg = createRegExeRegistry((args) => {
    calls.push(args);
    const [cmd, key] = args;
    if (cmd === 'add') {
      const di = args.indexOf('/d');
      store.set(key!.toLowerCase(), args[di + 1]!);
      return 'The operation completed successfully.\r\n';
    }
    if (cmd === 'query') {
      const v = store.get(key!.toLowerCase());
      if (v === undefined) throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      return `\r\n${key}\r\n    (Default)    REG_SZ    ${v}\r\n`;
    }
    if (cmd === 'delete') {
      if (!store.delete(key!.toLowerCase())) throw new Error('ERROR: key not found');
      return 'The operation completed successfully.\r\n';
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  });

  assert.equal(reg.read(CHROME_REG_KEY), undefined);
  reg.write(CHROME_REG_KEY, 'C:\\Users\\A B\\.doanything\\manifests\\com.doanything.host.chrome.json');
  assert.equal(
    reg.read(CHROME_REG_KEY),
    'C:\\Users\\A B\\.doanything\\manifests\\com.doanything.host.chrome.json',
  );
  reg.remove(CHROME_REG_KEY);
  assert.equal(reg.read(CHROME_REG_KEY), undefined);
  // Idempotent remove when already absent
  assert.doesNotThrow(() => reg.remove(CHROME_REG_KEY));

  assert.deepEqual(calls[0], ['query', CHROME_REG_KEY, '/ve']);
  assert.deepEqual(calls[1], [
    'add',
    CHROME_REG_KEY,
    '/ve',
    '/t',
    'REG_SZ',
    '/d',
    'C:\\Users\\A B\\.doanything\\manifests\\com.doanything.host.chrome.json',
    '/f',
  ]);
  assert.deepEqual(calls[3], ['delete', CHROME_REG_KEY, '/f']);
});

test('createRegExeRegistry rethrows delete error when key still exists', () => {
  const reg = createRegExeRegistry((args) => {
    if (args[0] === 'delete') throw new Error('Access is denied.');
    if (args[0] === 'query') return `\r\n${args[1]}\r\n    (Default)    REG_SZ    C:\\x.json\r\n`;
    return '';
  });
  assert.throws(() => reg.remove(EDGE_REG_KEY), /Access is denied/);
});

test('createMemoryRegistry is case-insensitive and supports dump', () => {
  const reg = createMemoryRegistry({ [EDGE_REG_KEY]: 'C:\\m\\edge.json' });
  assert.equal(reg.read(EDGE_REG_KEY.toLowerCase()), 'C:\\m\\edge.json');
  reg.write(MOZILLA_REG_KEY, 'C:\\m\\gecko.json');
  assert.equal(reg.read(MOZILLA_REG_KEY), 'C:\\m\\gecko.json');
  reg.remove(EDGE_REG_KEY.toUpperCase());
  assert.equal(reg.read(EDGE_REG_KEY), undefined);
  assert.deepEqual(reg.dump(), { [MOZILLA_REG_KEY]: 'C:\\m\\gecko.json' });
});
