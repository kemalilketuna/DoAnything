import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installed, onPath, type Env } from './apps.ts';

const env = (o: Partial<Env>): Env => ({ home: '/h', platform: 'darwin', exists: () => false, onPath: () => undefined, ...o });

test('macOS lists only present apps', () => {
  const r = installed(env({ exists: (p) => p === '/Applications/Zen.app' || p === '/Applications/Firefox Nightly.app' }));
  assert.deepEqual(r.map((a) => a.app), ['zen', 'nightly']);
  assert.equal(r[0].bin, '/Applications/Zen.app/Contents/MacOS/zen');
  assert.equal(r[0].profileRoot, '/h/Library/Application Support/zen');
  assert.equal(r[1].profileRoot, '/h/Library/Application Support/Firefox');
});

test('linux uses PATH and dot dirs', () => {
  const r = installed(env({ platform: 'linux', onPath: (b) => (b === 'firefox' ? '/usr/bin/firefox' : undefined) }));
  assert.deepEqual(r.map((a) => [a.app, a.bin, a.profileRoot]), [['firefox', '/usr/bin/firefox', '/h/.mozilla/firefox']]);
});

test('windows discovers browsers under Program Files, LocalAppData, and PATH', () => {
  const present = new Set([
    'C:\\Program Files\\Zen Browser\\zen.exe',
    'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Firefox Developer Edition\\firefox.exe',
    'C:\\Program Files\\Firefox Nightly\\firefox.exe',
  ]);
  const r = installed(
    env({
      home: 'C:\\Users\\Alice',
      platform: 'win32',
      exists: (p) => present.has(p),
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    }),
  );
  assert.deepEqual(
    r.map((a) => [a.app, a.bin, a.profileRoot]),
    [
      ['zen', 'C:\\Program Files\\Zen Browser\\zen.exe', 'C:\\Users\\Alice\\AppData\\Roaming\\zen'],
      ['firefox', 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe', 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox'],
      ['firefox-developer-edition', 'C:\\Users\\Alice\\AppData\\Local\\Firefox Developer Edition\\firefox.exe', 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox'],
      ['nightly', 'C:\\Program Files\\Firefox Nightly\\firefox.exe', 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox'],
    ],
  );

  // PATH fallback and custom APPDATA
  const r2 = installed(
    env({
      home: 'C:\\Users\\Alice',
      platform: 'win32',
      onPath: (b) => (b === 'zen.exe' ? 'D:\\Tools\\zen.exe' : undefined),
      env: { APPDATA: 'D:\\Roaming' },
    }),
  );
  assert.deepEqual(r2.map((a) => [a.app, a.bin, a.profileRoot]), [['zen', 'D:\\Tools\\zen.exe', 'D:\\Roaming\\zen']]);
});

test('onPath handles PATHEXT on Windows and POSIX PATH', () => {
  assert.equal(
    onPath('da', {
      platform: 'win32',
      path: 'C:\\Tools;C:\\Users\\Alice\\.doanything\\bin',
      pathext: '.COM;.EXE;.BAT;.CMD',
      exists: (p) => p === 'C:\\Users\\Alice\\.doanything\\bin\\da.cmd',
    }),
    'C:\\Users\\Alice\\.doanything\\bin\\da.cmd',
  );
  assert.equal(
    onPath('zen.exe', {
      platform: 'win32',
      path: 'C:\\Zen',
      exists: (p) => p === 'C:\\Zen\\zen.exe',
    }),
    'C:\\Zen\\zen.exe',
  );
  assert.equal(
    onPath('firefox', {
      platform: 'linux',
      path: '/usr/local/bin:/usr/bin',
      exists: (p) => p === '/usr/bin/firefox',
    }),
    '/usr/bin/firefox',
  );
});

test('nothing installed', () => assert.deepEqual(installed(env({})), []));
