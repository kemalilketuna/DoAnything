#!/bin/sh
# Install or update DoAnything: ./install.sh [--no-host] [--home <dir>] [--user-data-dir <dir>] [--allow-unsigned] | --uninstall
# Without a clone: curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh
# --no-host: only the extension, to run scripts; no da, native host or agent skill (curl ... | sh -s -- --no-host).
set -eu
REPO_URL=https://github.com/kemalilketuna/DoAnything
# --home <dir> installs into another home, so the curl-mode app dir lives there too (absolute: we cd later).
H=$HOME; PREV=""
for A in "$@"; do [ "$PREV" != --home ] || H=$A; PREV=$A; done
case "$H" in /*) ;; *) H="$(pwd)/$H" ;; esac
APP="$H/.doanything/app"
PNPM_VERSION=12.23.0
NODE_MIN="22.18"

die() { echo "error: $*" >&2; exit 1; }

NO_HOST=""
case " $* " in *" --no-host "*) NO_HOST=1 ;; esac
HOST="$H/.doanything/bin/host" # the first thing an install with the host writes
case " $* " in *" --uninstall "*) ;; *)
  # Dropping the app dir under it would leave a host that cannot start.
  [ -z "$NO_HOST" ] || [ ! -e "$HOST" ] || die "da and its host are installed; for the extension only, first run: $APP/install.sh --uninstall (in a clone: ./install.sh --uninstall), then this again. Scripts stay in the browser" ;;
esac

# Only for a clone, or where the release's da binary does not run.
need_node() {
  command -v node >/dev/null 2>&1 || die "Node.js $NODE_MIN+ is required $1. Get it from https://nodejs.org or: brew install node / nvm install 22"
  # Node runs the TypeScript host directly (type stripping) without flags from 22.18.
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' \
    || die "Node $(node -v) is too old, need $NODE_MIN+ $1 (nvm install 22, or brew install node)"
}

# SHA-256 of a file, whichever tool exists; verify FILE NAME SUMS aborts unless SUMS lists NAME with FILE's hash.
if command -v sha256sum >/dev/null 2>&1; then HASH="sha256sum"; elif command -v shasum >/dev/null 2>&1; then HASH="shasum -a 256"; else HASH=""; fi
verify() {
  [ -n "$HASH" ] || die "sha256sum or shasum is required to verify the download"
  WANT=$(awk -v n="$2" '$2==n||$2=="*"n{print $1; exit}' "$3")
  [ -n "$WANT" ] || die "SHA256SUMS has no entry for $2"
  GOT=$($HASH "$1" | awk '{print $1}')
  [ "$GOT" = "$WANT" ] || die "checksum mismatch for $2 (expected $WANT, got $GOT); not installing"
}

# Piped from curl (not a real file next to a checkout): fetch the latest release's source into $APP and run its install.sh.
# Replaced on every run, so the host and the unpacked extension keep one stable path; scripts live in the browser's extension.
# Optional and stronger than a checksum: proves the release workflow built FILE (a SHA256SUMS in the same release cannot).
# Sets ATT, warns visibly when gh cannot check it, aborts when gh says it was not built by this repo's workflow.
attest() {
  if ! command -v gh >/dev/null 2>&1; then ATT="provenance not checked: gh not available"
  elif ! gh auth status >/dev/null 2>&1; then ATT="provenance not checked: gh not logged in"
  elif gh attestation verify "$1" --repo "${REPO_URL#https://github.com/}" >/dev/null 2>&1; then ATT="provenance verified"; return
  else die "$2 could not be verified as built by this repo's release workflow and may have been tampered with; do not install it, and report it at $REPO_URL/issues"; fi
  echo "warning: only the checksum of $2 was checked, not who built it ($ATT); install gh and run gh auth login for full verification" >&2
}

# Piped, $0 is the shell ("sh", "bash"), so a file of that name in a hostile cwd must not count: require the script's own name.
if [ "${0##*/}" != install.sh ] || [ ! -f "$0" ] || [ ! -f "$(dirname "$0")/extension/package.json" ]; then
  [ -n "$HASH" ] || die "sha256sum or shasum is required to verify the download"
  TAG=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPO_URL/releases/latest") || die "cannot reach $REPO_URL"
  TAG=${TAG##*/}
  case "$TAG" in v*) ;; *) die "no release found at $REPO_URL/releases" ;; esac
  TMP=$(mktemp -d)
  SRC="doanything-${TAG#v}-src.tar.gz"
  # The tarball is built and checksummed by the release workflow (not GitHub's on-the-fly archive).
  curl -fsSL -o "$TMP/SHA256SUMS" "$REPO_URL/releases/download/$TAG/SHA256SUMS" \
    || die "release $TAG has no SHA256SUMS (published before checksums); refusing to install unverified code"
  curl -fsSL -o "$TMP/$SRC" "$REPO_URL/releases/download/$TAG/$SRC" || die "download of $TAG failed"
  verify "$TMP/$SRC" "$SRC" "$TMP/SHA256SUMS"
  attest "$TMP/$SRC" "$SRC"
  PROV="checksum verified; $ATT"
  mkdir "$TMP/src" && tar -xz -C "$TMP/src" --strip-components=1 -f "$TMP/$SRC" || die "unpacking $SRC failed"
  rm -rf "$APP" && mkdir -p "$(dirname "$APP")" && mv "$TMP/src" "$APP" && rm -rf "$TMP"
  echo "DoAnything $TAG in $APP ($PROV)"
  # stdin is the curl pipe; give the Zen prompt and `da start` the terminal when there is one.
  if (: </dev/tty) 2>/dev/null; then exec sh "$APP/install.sh" "$@" </dev/tty; fi
  exec sh "$APP/install.sh" "$@"
fi

# Relative --home/--user-data-dir mean the caller's directory, so install.ts runs from there.
ORIG=$(pwd)
cd "$(dirname "$0")"
ROOT=$(pwd)
DA="$ROOT/dist/da" # the release's compiled da: CLI, host and installer in one; a clone has none and runs its .ts files
da() { if [ -x "$DA" ]; then "$DA" "$@"; else node "$ROOT/host/da.ts" "$@"; fi; }
install_ts() { (cd "$ORIG" && if [ -x "$DA" ]; then "$DA" __install "$@"; else node "$ROOT/host/install.ts" "$@"; fi); }

# corepack is not bundled with Node 25+, so fall back to npx.
pnpm() { if command -v pnpm >/dev/null 2>&1; then command pnpm "$@"; else npx -y "pnpm@$PNPM_VERSION" "$@"; fi; }

case " $* " in *" --uninstall "*)
  # Neither: a --no-host install, nothing registered to undo.
  if [ -x "$DA" ] || [ -e "$HOST" ]; then
    [ -x "$DA" ] || need_node "to uninstall"
    install_ts "$@"
  fi
  [ "$ROOT" != "$APP" ] || { rm -rf "$APP"; echo "removed $APP"; }
  exit ;;
esac

# Checked up front: under set -e a missing tool would stop the install halfway.
command -v unzip >/dev/null 2>&1 || die "unzip is required (apt install unzip)"

VERSION=$(sed -n 's/^  "version": "\(.*\)".*/\1/p' extension/package.json)
URL=$(git remote get-url origin 2>/dev/null | sed -E 's#^git@github.com:#https://github.com/#; s#\.git$##') || URL=""
[ -n "$URL" ] || URL=$REPO_URL
REL="$URL/releases/download/v$VERSION"
# Tests (--home) download nothing and open nothing.
HOME_GIVEN=""
case " $* " in *" --home "*) HOME_GIVEN=1; NO_OPEN=1 ;; esac

# Puts the release's da binary at $DA. Leaves none when the release has none for this system or it does not run here.
fetch_da() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) T=darwin-arm64 ;;
    Darwin-x86_64) T=darwin-x64 ;;
    Linux-x86_64) T=linux-x64 ;;
    Linux-aarch64|Linux-arm64) T=linux-arm64 ;;
    *) return 0 ;;
  esac
  N="doanything-$VERSION-da-$T.zip"
  DAZIP="$ROOT/extension/.output/da.zip"
  grep -q "[ *]$N\$" "$SUMS" || { rm -f "$DA"; return 0; }
  curl -fsSL -o "$DAZIP" "$REL/$N" || die "could not download $REL/$N; run the installer again"
  verify "$DAZIP" "$N" "$SUMS"
  attest "$DAZIP" "$N"
  mkdir -p dist
  rm -f "$DA" # unlinked, never written over: the browser may be running it
  unzip -q "$DAZIP" -d dist
  rm -f "$DAZIP"
  chmod 755 "$DA"
  "$DA" help >/dev/null 2>&1 || { rm -f "$DA"; echo "warning: the da binary does not run on this system; using Node instead" >&2; }
}

# The release's prebuilt extension when the extension sources match tag v$VERSION (a release tarball, no .git, always does);
# otherwise (local changes) build here.
PREBUILT=""
ZIP="$ROOT/extension/.output/chrome.zip"
mkdir -p extension/.output
SUMS="$ROOT/extension/.output/SHA256SUMS"
if [ -z "$HOME_GIVEN" ] && { [ ! -e .git ] || git diff --quiet "v$VERSION" -- extension shared pnpm-lock.yaml 2>/dev/null; } \
  && curl -fsSL -o "$SUMS" "$REL/SHA256SUMS" 2>/dev/null \
  && curl -fsSL -o "$ZIP" "$REL/doanything-$VERSION-chrome.zip" 2>/dev/null; then
  verify "$ZIP" "doanything-$VERSION-chrome.zip" "$SUMS"
  attest "$ZIP" "doanything-$VERSION-chrome.zip"
  rm -rf extension/.output/chrome-mv3
  unzip -q "$ZIP" -d extension/.output/chrome-mv3
  PREBUILT=1
  echo "Using the prebuilt v$VERSION release."
  # A clone keeps running its own .ts files, so edits to the host take effect.
  if [ -z "$NO_HOST" ] && [ ! -e .git ]; then fetch_da; fi
else
  need_node "to build the extension"
  # Server deps (workerd etc., ~350 MB) are only needed to test/deploy the sync server.
  pnpm install --frozen-lockfile --filter '!@doanything/server'
  pnpm build
fi
rm -f "$ZIP" "$SUMS"
[ -n "$NO_HOST" ] || [ -x "$DA" ] || need_node "for da here"

# Gecko browsers found: the same places as gecko/apps.ts (a test compares them), which --no-host has nothing to run with.
has() { case "$GECKO" in *" $1 "*) return 0 ;; esac; return 1; }
GECKO=""
while IFS='|' read -r NAME MACAPP BIN; do
  if [ "$(uname -s)" = Darwin ]; then
    if [ -d "$MACAPP" ]; then GECKO="$GECKO $NAME "; fi
  elif command -v "$BIN" >/dev/null 2>&1; then GECKO="$GECKO $NAME "; fi
done <<LIST
zen|/Applications/Zen.app|zen
firefox|/Applications/Firefox.app|firefox
firefox-developer-edition|/Applications/Firefox Developer Edition.app|firefox-developer-edition
nightly|/Applications/Firefox Nightly.app|firefox-nightly
LIST
[ -z "$GECKO" ] || [ -n "$PREBUILT" ] || command -v zip >/dev/null 2>&1 || die "zip is required to package the Zen/Firefox build (apt install zip)"
UNSIGNED=""
case " $* " in *" --allow-unsigned "*) UNSIGNED=1 ;; esac
if has zen && [ -z "$NO_HOST" ] && [ -z "$UNSIGNED" ] && [ -t 0 ] && [ -t 1 ]; then
  echo "Zen only runs add-ons signed by Mozilla; DoAnything built from source is not."
  echo "Saying yes sets xpinstall.signatures.required=false in your Zen profile (user.js); ./install.sh --uninstall reverts it."
  printf 'Allow unsigned add-ons in Zen? [y/N] '
  read -r ANS || ANS=n
  case "$ANS" in y|Y|yes|Yes) UNSIGNED=1 ;; esac
fi
[ -n "$NO_HOST" ] || install_ts "$@" ${UNSIGNED:+--allow-unsigned}

XPI="$ROOT/dist/doanything-$VERSION-unsigned.xpi"
SIGNED="$ROOT/dist/doanything-$VERSION.xpi"
if [ -n "$GECKO" ]; then
  mkdir -p dist
  rm -f "$XPI" "$SIGNED"
  if [ -z "$HOME_GIVEN" ] && [ -n "$URL" ] && curl -fsSL -o "$SIGNED" "$REL/doanything-$VERSION.xpi" 2>/dev/null; then
    # Checked like the rest: a Zen that allows unsigned add-ons would take a tampered XPI.
    curl -fsSL -o "$SUMS" "$REL/SHA256SUMS" 2>/dev/null || die "release v$VERSION has no SHA256SUMS; refusing to use its XPI unverified"
    verify "$SIGNED" "doanything-$VERSION.xpi" "$SUMS"
    attest "$SIGNED" "doanything-$VERSION.xpi"
    rm -f "$SUMS"
  else
    rm -f "$SIGNED"
  fi
  if [ -n "$PREBUILT" ]; then
    [ -f "$SIGNED" ] || die "could not download $REL/doanything-$VERSION.xpi"
    XPI=$SIGNED # nothing built here, so Zen takes the signed build too
  else
    (cd extension/.output/firefox-mv3 && zip -qr "$XPI" .)
  fi
fi

EXT="$ROOT/extension/.output/chrome-mv3"
# Chrome steps unless only Gecko browsers are present.
CHROME=1
if [ -n "$GECKO" ] && [ ! -d "/Applications/Google Chrome.app" ] && ! command -v google-chrome >/dev/null 2>&1 && ! command -v chromium >/dev/null 2>&1; then CHROME=""; fi
[ -z "$CHROME" ] || cat <<MSG

Chrome, last step (one time):
  1. Open chrome://extensions and turn on "Developer mode" (top right).
  2. Click "Load unpacked" and pick: $EXT
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
MSG

# Brave takes the same unpacked extension (host/install.ts registers the host for it).
BRAVE=""
if [ -d "/Applications/Brave Browser.app" ] || command -v brave-browser >/dev/null 2>&1 || command -v brave >/dev/null 2>&1; then BRAVE=1; fi
[ -z "$BRAVE" ] || cat <<MSG

Brave, last step (one time):
  1. Open brave://extensions and turn on "Developer mode" (top right).
  2. Click "Load unpacked" and pick: $EXT
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
MSG

EDGE=""
if [ -d "/Applications/Microsoft Edge.app" ] || command -v microsoft-edge >/dev/null 2>&1 || command -v microsoft-edge-stable >/dev/null 2>&1; then EDGE=1; fi
[ -z "$EDGE" ] || cat <<MSG

Edge, last step (one time):
  1. Open edge://extensions and turn on "Developer mode" (left sidebar).
  2. Click "Load unpacked" and pick: $EXT
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
MSG

# Convenience only; skipped in tests (--home) or with NO_OPEN=1, and never fatal.
if [ -n "$NO_HOST" ]; then
  if has zen && [ -f "$SIGNED" ]; then
    if [ "$(uname -s)" = Darwin ]; then ZENCMD='open -a Zen'; else ZENCMD=zen; fi
    printf '\nZen: open the signed add-on: %s "%s"\n' "$ZENCMD" "$SIGNED"
  fi
elif has zen && [ -z "$HOME_GIVEN" ] && [ -t 0 ] && [ -t 1 ]; then
  echo
  da start zen --restart --install "$XPI" || echo "Retry: da start zen --restart --install \"$XPI\""
elif has zen; then
  cat <<MSG

Zen: quit it if it is running, then:
  da start zen --restart --install "$XPI"
MSG
fi

if has firefox; then
  if [ -f "$SIGNED" ]; then
    if [ "$(uname -s)" = Darwin ]; then FXCMD='open -a Firefox'; elif [ -n "$NO_HOST" ]; then FXCMD=firefox; else FXCMD='da start firefox --install'; fi
    printf '\nFirefox: open the signed add-on: %s "%s"\n' "$FXCMD" "$SIGNED"
  else
    [ -n "$HOME_GIVEN" ] || echo "no signed build for $VERSION; maintainers: push tag v$VERSION to release it"
  fi
fi

# One extensions page, like install.ps1: Brave if installed, then Chrome, then Edge.
if [ -z "${NO_OPEN:-}" ] && { [ -n "$CHROME" ] || [ -n "$BRAVE" ] || [ -n "$EDGE" ]; }; then
  case "$(uname -s)" in
    Darwin)
      if [ -n "$BRAVE" ]; then open -a "Brave Browser" "brave://extensions" 2>/dev/null || true
      elif [ -d "/Applications/Google Chrome.app" ] || [ -z "$EDGE" ]; then open -a "Google Chrome" "chrome://extensions" 2>/dev/null || true
      else open -a "Microsoft Edge" "edge://extensions" 2>/dev/null || true; fi
      open -R "$EXT" 2>/dev/null || true ;;
    *) xdg-open "$EXT" >/dev/null 2>&1 || true ;;
  esac
fi

echo
if [ -n "$NO_HOST" ]; then echo "Then open a link to a .user.js file in the browser: the extension offers to install it."; else echo "Then run: da doctor"; fi
