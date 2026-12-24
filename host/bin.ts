// Entry of the release's `da` binary (host/compile.ts): the CLI, the native host and the installer in one file, so users
// need no Node. __host and __install are for the launchers and install.sh, not for people.
const cmd = process.argv[2];
if (cmd === '__host') await import('./host.ts');
else if (cmd === '__install') await import('./install.ts');
else await import('./da.ts');

export {};
