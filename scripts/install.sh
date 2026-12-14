#!/bin/sh
# Everlit server installer for Ubuntu 24.04 (also works on recent Debian and Ubuntu releases).
#
#   curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh
#
# Installs what is missing (Node.js 22, git, Docker, mise, Tailscale), installs the everlit
# package, and runs `everlit server install`: an `everlit` user, /etc/everlit, a systemd service,
# and Tailscale Serve for the dashboard. Safe to run again to upgrade.
#
# Environment:
#   EVERLIT_VERSION      release to install, e.g. 0.1.0 (default: the latest GitHub release)
#   EVERLIT_PACKAGE      install from this .tgz (path or URL) instead
#   ANTHROPIC_API_KEY    used instead of prompting
#   EVERLIT_SKIP_DOCKER=1     do not install Docker (repo services will be unavailable)
#   EVERLIT_SKIP_TAILSCALE=1  do not install or start Tailscale (pass EVERLIT_PUBLIC_URL)
#   EVERLIT_PUBLIC_URL   dashboard address, when it cannot be read from Tailscale
#   EVERLIT_NO_SERVICE=1      configure only; do not start the service (containers, tests)
set -eu

say() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  if [ -f "$0" ] && command -v sudo >/dev/null 2>&1; then
    say "Re-running with sudo"
    exec sudo -E sh "$0" "$@"
  fi
  die "Run this as root: curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh"
fi

# shellcheck source=/dev/null
. /etc/os-release 2>/dev/null || true
case "${ID:-}" in
  ubuntu|debian) ;;
  *) say "This installer is written for Ubuntu 24.04; ${PRETTY_NAME:-this system} may need manual steps." ;;
esac

export DEBIAN_FRONTEND=noninteractive
need_apt=""
for pkg in curl ca-certificates git gnupg tar; do
  dpkg -s "$pkg" >/dev/null 2>&1 || need_apt="$need_apt $pkg"
done
if [ -n "$need_apt" ]; then
  say "Installing:$need_apt"
  apt-get update -qq
  # shellcheck disable=SC2086
  apt-get install -y -qq $need_apt >/dev/null
fi

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt 22 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

if [ "${EVERLIT_SKIP_DOCKER:-0}" != "1" ] && ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | sh >/dev/null
fi

# The everlit user (also created by `everlit server install`; needed here for mise).
if ! id -u everlit >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/everlit --shell /bin/bash everlit
fi
if ! [ -x /var/lib/everlit/.local/bin/mise ]; then
  say "Installing mise (per-repo runtimes) for the everlit user"
  su - everlit -c 'curl -fsSL https://mise.run | sh' >/dev/null 2>&1
fi

if [ "${EVERLIT_SKIP_TAILSCALE:-0}" != "1" ]; then
  if ! command -v tailscale >/dev/null 2>&1; then
    say "Installing Tailscale"
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  fi
  if ! tailscale status >/dev/null 2>&1; then
    say "Connecting to your tailnet (open the link it prints to approve this server)"
    tailscale up --ssh
  else
    tailscale set --ssh >/dev/null 2>&1 || true
  fi
fi

# Everlit is distributed as a package attached to each GitHub release, not through the npm registry.
releases=https://github.com/drk1rd/everlit/releases
if [ -n "${EVERLIT_PACKAGE:-}" ]; then
  package=$EVERLIT_PACKAGE
elif [ -n "${EVERLIT_VERSION:-}" ]; then
  package="$releases/download/v$EVERLIT_VERSION/everlit-$EVERLIT_VERSION.tgz"
else
  package="$releases/latest/download/everlit.tgz"
fi
say "Installing Everlit ${EVERLIT_VERSION:-(latest release)}"
npm install -g --no-fund --no-audit "$package" >/dev/null

set -- server install
[ -n "${EVERLIT_PUBLIC_URL:-}" ] && set -- "$@" --public-url "$EVERLIT_PUBLIC_URL"
[ "${EVERLIT_NO_SERVICE:-0}" = "1" ] && set -- "$@" --no-service
# Reading the API key needs a terminal even when this script arrives through a pipe.
if [ -t 1 ] && [ -r /dev/tty ]; then
  everlit "$@" </dev/tty
else
  everlit "$@"
fi
