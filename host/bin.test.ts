import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { HOST_NAME } from '../shared/constants.ts';
import { createFrameDecoder, encodeFrame } from '../shared/framing.ts';
import { compiledApp } from './fixtures.ts';

const isWin = process.platform === 'win32';
const noBun = spawnSync('bun', ['--version']).status !== 0 && 'needs bun on PATH (CI has it)';
const execP = promisify(execFile);

// The release's binary, end to end: it installs itself, its launcher speaks native messaging, the CLI reaches the host.
test('the compiled da installs, hosts and uninstalls without Node or the .ts files', { skip: noBun, timeout: 120_000 }, async (t) => {
  // native: also spells out a short Windows name (RUNNER~1), as the binary's own path is
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dab-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const bin = compiledApp(path.join(tmp, 'app'));
  const home = path.join(tmp, 'h');
  const chrome = path.join(home, isWin ? 'AppData/Local/Google/Chrome/User Data' : 'Library/Application Support/Google/Chrome');
  fs.mkdirSync(chrome, { recursive: true });
  // `da` is called in any folder, a hostile clone too: its Bun config must not load.
  const cwd = path.join(tmp, 'clone');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, '.env'), 'DA_BROWSER=zen\n');
  fs.writeFileSync(path.join(cwd, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
  fs.writeFileSync(path.join(cwd, 'evil.ts'), `require('node:fs').writeFileSync(${JSON.stringify(path.join(tmp, 'pwned'))}, '');\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, DOANYTHING_HOME: path.join(home, '.doanything'), DOANYTHING_APPS: 'none' };
  delete env.DA_BROWSER;
  const da = (...a: string[]) => execP(bin, a, { cwd, env, timeout: 30_000 }).catch((e) => e as { stdout: string; stderr: string });

  assert.match((await da('__install', '--home', home)).stdout, /native host manifest/);
  const launcher = path.join(home, '.doanything/bin', isWin ? 'host.cmd' : 'host');
  assert.ok(fs.readFileSync(launcher, 'utf8').includes(`"${bin}" "__host"`));
  if (!isWin) assert.equal(fs.readlinkSync(path.join(home, '.local/bin/da')), bin);
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/doanything/SKILL.md')));

  const host = spawn(isWin ? `"${launcher}"` : launcher, { cwd, env, shell: isWin, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise((r) => host.on('exit', r));
  t.after(() => host.kill());
  await new Promise<void>((ready, fail) => {
    const dec = createFrameDecoder((m) => {
      const { op, id } = m as { op?: string; id?: number };
      if (op === 'ready') ready();
      else if (op === 'tabs') host.stdin.write(encodeFrame({ id, ok: true, result: [{ id: 7, url: 'https://a.com/', title: 'A' }] }));
      else host.stdin.write(encodeFrame({ id, ok: false, error: 'not in this test' }));
    });
    host.stdout.on('data', (c: Buffer) => dec.push(c));
    void exited.then(() => fail(new Error('the host exited early')));
  });
  assert.equal((await da('tabs')).stdout.trim(), '7\thttps://a.com/\tA');
  const report = (await da('doctor', '--home', home)).stdout;
  if (!isWin) assert.match(report, /✓ chrome: native manifest/); // Windows: --home never writes the real registry
  assert.match(report, /✓ chrome\/.*: host connected/);
  assert.doesNotMatch(report, /node:/);
  assert.ok(!fs.existsSync(path.join(tmp, 'pwned')), 'the binary ran a bunfig.toml preload from the current folder');
  host.stdin.end();
  await exited;

  await da('__install', '--home', home, '--uninstall');
  assert.ok(!fs.existsSync(launcher));
  if (!isWin) {
    assert.ok(!fs.existsSync(path.join(chrome, 'NativeMessagingHosts', `${HOST_NAME}.json`)));
    assert.ok(!fs.existsSync(path.join(home, '.local/bin/da')));
  }
});
