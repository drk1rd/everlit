#!/bin/sh
# Installs the everlit command and the laptop daemon (macOS, Linux or WSL), from the latest
# GitHub release:
#
#   curl -fsSL https://everlit.drk1rd.com/cli.sh | sh
#
# Then pair the laptop with the command your dashboard shows (Devices → Pair a device).
# Environment: EVERLIT_VERSION (e.g. 0.1.0) for a specific release, EVERLIT_PACKAGE for a .tgz.
set -eu

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1mxx\033[0m %s\n' "$*" >&2; exit 1; }

repo=https://github.com/drk1rd/everlit/releases
if [ -n "${EVERLIT_PACKAGE:-}" ]; then
  url=$EVERLIT_PACKAGE
elif [ -n "${EVERLIT_VERSION:-}" ]; then
  url="$repo/download/v$EVERLIT_VERSION/everlit-$EVERLIT_VERSION.tgz"
else
  url="$repo/latest/download/everlit.tgz"
fi

command -v node >/dev/null 2>&1 || die "Everlit needs Node.js 22 or newer: https://nodejs.org"
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || die "Everlit needs Node.js 22 or newer; this is $(node --version)."

say "Installing everlit from $url"
if ! npm install -g --no-fund --no-audit "$url"; then
  die "npm could not install globally. If that was a permissions error, use a Node version manager (nvm, fnm or mise), or see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally"
fi
say "Installed everlit $(everlit --version)."
echo "Next: on your dashboard choose Devices → Pair a device, and run the login command it shows."
