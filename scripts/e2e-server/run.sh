#!/bin/bash
# Full-stack check of a release on a real systemd Ubuntu 24.04 server (in Docker):
# install.sh installs the packed tarball as a service, then smoke.mjs drives it as the owner and a
# laptop would: owner setup, import, pairing, a session from the laptop with carry-in, approvals,
# a command on the laptop through the hands daemon, the diff, memory, everlit pull, the morning
# report, and a service restart. The agent is a scripted plugin, so no model or API key is used.
#
#   pnpm e2e:server        (needs Docker; builds and packs first)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
pkg="$(mktemp -d)"
name="everlit-e2e-server-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$pkg"; }
trap cleanup EXIT

(cd "$repo" && pnpm build >/dev/null)
(cd "$repo/apps/cli" && pnpm pack --pack-destination "$pkg" >/dev/null && rm -f README.md LICENSE)
mv "$pkg"/everlit-*.tgz "$pkg/everlit.tgz"
docker build -q -t everlit-e2e-server "$here" >/dev/null
docker run -d --name "$name" --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw -v "$repo":/repo:ro -v "$here":/stack:ro -v "$pkg":/pkg:ro \
  everlit-e2e-server >/dev/null
for _ in $(seq 1 30); do
  state="$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)"
  [ "$state" = running ] || [ "$state" = degraded ] && break
  sleep 1
done
docker exec "$name" bash /stack/run-inside.sh
