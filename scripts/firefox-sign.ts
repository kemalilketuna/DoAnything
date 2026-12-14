// Maintainer only: builds, then signs the Gecko extension (AMO unlisted). Keys come from the env, never from the repo.
import { spawnSync } from 'node:child_process';

if (!process.env.WEB_EXT_API_KEY || !process.env.WEB_EXT_API_SECRET) {
  console.error('firefox:sign needs WEB_EXT_API_KEY and WEB_EXT_API_SECRET (AMO > Tools > Manage API Keys) in the environment');
  process.exit(1);
}
const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run('pnpm', ['build']);
run('pnpm', ['exec', 'web-ext', 'sign', '--channel', 'unlisted', '--source-dir', 'extension/.output/firefox-mv3', '--artifacts-dir', 'dist']);
