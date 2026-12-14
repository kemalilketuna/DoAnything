import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// DoAnything's data directory under a user's home.
export const dataDirIn = (home: string, platform: NodeJS.Platform = process.platform) =>
  (platform === 'win32' ? path.win32 : path.posix).join(home, '.doanything');
// The one in use; DOANYTHING_HOME moves it (tests, --home installs).
export const homeDir = () => process.env.DOANYTHING_HOME || dataDirIn(os.homedir());

// Windows has no 0700: the data dir is private only through the ACL it inherits from the user profile, so it must sit
// inside the profile. Call it once the dir exists, so realpath gives long names, not 8.3 ones (C:\Users\RUNNER~1).
export function assertPrivateHome(
  dir = homeDir(),
  platform: NodeJS.Platform = process.platform,
  profile = os.homedir(),
  real = (p: string) => fs.realpathSync.native(p),
): void {
  if (platform !== 'win32') return;
  const d = real(dir).toLowerCase();
  const h = real(profile).toLowerCase().replace(/\\+$/, '');
  if (d !== h && !d.startsWith(h + '\\'))
    throw new Error(`the data dir ${dir} is outside your user profile (${profile}); on Windows only folders inside the profile are private to you, so it is refused`);
}

// Private file, replaced atomically: temp (mode 0600) then rename, so a crash never leaves a half file and a link
// swapped in is replaced, never written through. The temp is removed if anything fails.
export function writePrivate(file: string, data: string | Buffer, tmp = `${file}.${process.pid}.tmp`): void {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  assertPrivateHome();
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
