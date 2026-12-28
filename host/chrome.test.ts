import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SILENT, mainCommandLine, startChrome, type Deps } from './chrome.ts';

const APP = '/Applications/Google Chrome.app';
// `states`: what running() answers, call by call; the last one stays.
const setup = (states: (string | undefined)[], over: Partial<Deps> = {}) => {
  const out: string[] = [], launched: string[][] = [];
  const d: Deps = {
    bin: () => APP, running: () => (states.length > 1 ? states.shift() : states[0]), other: () => false, launch: (c, a) => void launched.push([c, ...a]),
    sleep: async () => {}, isTTY: false, log: (m) => void out.push(m), platform: 'darwin', ...over,
  };
  return { d, out, launched };
};

test('not running: starts Chrome with the flag and checks that it took', async () => {
  const mac = setup([undefined, `chrome ${SILENT}`]);
  await startChrome({}, mac.d);
  assert.deepEqual(mac.launched, [['open', '-a', APP, '--args', SILENT]]);
  assert.deepEqual(mac.out, ['started Chrome without the debugging bar']);

  const beside = setup([undefined, `chrome ${SILENT}`], { other: () => true });
  await startChrome({}, beside.d);
  assert.deepEqual(beside.launched, [['open', '-n', '-a', APP, '--args', SILENT]]);

  const linux = setup([undefined, `chrome ${SILENT}`], { platform: 'linux', bin: () => '/usr/bin/google-chrome' });
  await startChrome({}, linux.d);
  assert.deepEqual(linux.launched, [['/usr/bin/google-chrome', SILENT]]);

  await assert.rejects(startChrome({}, setup([undefined]).d), /did not start with --silent/);
  await assert.rejects(startChrome({}, setup([undefined], { bin: () => undefined }).d), /not installed/);
});

test('running with the flag: only brought to the front', async () => {
  const s = setup([`chrome ${SILENT}`]);
  await startChrome({ restart: true }, s.d);
  assert.deepEqual(s.launched, [['open', '-a', APP]]);
});

test('running without the flag: an error, or --restart waits for the user to quit', async () => {
  const no = setup(['chrome']);
  await assert.rejects(startChrome({}, no.d), /already running with the debugging bar on.*da start chrome --restart/);
  assert.equal(no.launched.length, 0);

  const yes = setup(['chrome', 'chrome', undefined, `chrome ${SILENT}`]);
  await startChrome({ restart: true }, yes.d);
  assert.match(yes.out[0]!, /^Quit Chrome \(Cmd\+Q\)/);
  assert.equal(yes.launched.length, 1);

  const stuck = setup(['chrome']);
  await assert.rejects(startChrome({ restart: true }, stuck.d), /did not quit/);
  assert.equal(stuck.launched.length, 0);
});

test('Windows: the main process, not a child, a separate profile folder or another chrome.exe', () => {
  const bin = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const others = [`"${bin}" --type=renderer`, `"${bin}" --user-data-dir=C:\\t`, '"C:\\Chromium\\chrome.exe"', ''];
  assert.equal(mainCommandLine(others.join('\r\n'), bin), undefined);
  assert.equal(mainCommandLine([...others, `"${bin.toLowerCase()}" ${SILENT}`].join('\r\n'), bin), `"${bin.toLowerCase()}" ${SILENT}`);
});
