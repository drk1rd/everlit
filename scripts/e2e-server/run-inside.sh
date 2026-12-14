#!/bin/bash
set -euo pipefail
# Runs inside the test container (see run.sh). /repo is the repo, /stack this folder, /pkg the packed tarball.
git config --system safe.directory '*'
git config --system user.name smoke; git config --system user.email smoke@example.test
git config --system init.defaultBranch main

# The project on its "GitHub" (a local origin), and the laptop user's clone of it.
mkdir -p /srv/shop && cd /srv/shop
cat > package.json <<'J'
{ "name": "shop", "private": true, "scripts": { "test": "node -e \"console.log('laptop tests pass')\"" } }
J
echo '# shop' > README.md
git init -q && git add . && git commit -qm init
chmod -R a+rX /srv
cp /stack/scripted-agent.mjs /srv/scripted-agent.mjs && chmod a+r /srv/scripted-agent.mjs

echo "== install.sh (real systemd, no Tailscale or Docker in this container)"
EVERLIT_PACKAGE=/pkg/everlit.tgz EVERLIT_SKIP_DOCKER=1 EVERLIT_SKIP_TAILSCALE=1 \
  EVERLIT_PUBLIC_URL=http://127.0.0.1:7420 ANTHROPIC_API_KEY=sk-ant-not-used-here \
  sh /repo/scripts/install.sh 2>&1 | grep -vE "^npm notice|mise: run|eval|mise doctor|^$" | tail -12
systemctl is-active everlit && systemctl is-enabled everlit

# The laptop: a separate user with Node and the everlit CLI (same machine, for the test).
useradd -m -s /bin/bash laptop
su - laptop -c 'git clone -q /srv/shop ~/shop'
mkdir -p /home/laptop/.everlit
printf 'folders: ["/home/laptop/shop"]\ncommands:\n  - match: "npm test"\nread_files: false\ntimeout_seconds: 120\n' > /home/laptop/.everlit/hands.yaml
chown -R laptop:laptop /home/laptop/.everlit

# Use the scripted plugin agent instead of a real model.
cat >> /etc/everlit/config.yaml <<'Y'
agents:
  default: scripted
  available:
    - { type: module, id: scripted, module: /srv/scripted-agent.mjs }
Y
systemctl restart everlit
for _ in $(seq 1 40); do curl -sf http://127.0.0.1:7420/v1/health >/dev/null && break; sleep 0.5; done

node /stack/smoke.mjs
echo "== everlit doctor --server"
everlit doctor --server 2>&1 || true
echo "== service journal (last lines)"
journalctl -u everlit --no-pager -n 5 -o cat | cut -c1-220
