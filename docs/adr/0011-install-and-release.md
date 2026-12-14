# 0011 — Install and release

Status: accepted · 2026-12-14

## Decision

- **One package, `everlit`, distributed through GitHub releases.** It holds the CLI (`everlit`), the host (`everlit-host`), the hands MCP shim and the built dashboard, bundled by tsup. Workspace packages are bundled in; npm dependencies stay external and are listed in the package (`scripts/check-deps.mjs` enforces it), so native modules such as better-sqlite3 build on the target machine. Laptops and servers install the same package. It is not published to the npm registry, which would publish the maintainer's email address; instead the release workflow attaches it to each GitHub release (`everlit-<version>.tgz`, plus `everlit.tgz` for the latest), and npm installs it from that URL. `install.sh` (server) and `cli.sh` (laptop), both served from the project site, do this for you.
- **The host listens on loopback; Tailscale Serve publishes it.** `everlit server install` writes `listen: localhost`, and `tailscale serve --bg --https=443 http://127.0.0.1:<port>` gives the dashboard the tailnet name with a real certificate. This is stricter than binding the Tailscale address directly (nothing on the tailnet can reach the raw port) and gives HTTPS, which passkeys, Secure cookies and web push need. Previews still bind the Tailscale address (`preview.bind: tailscale`), because each runs on its own port.
- **`everlit server install`** (root) creates the system user `everlit` (home `/var/lib/everlit`, added to the `docker` group), `/etc/everlit/config.yaml` (kept if present, but validated), `/etc/everlit/everlit.env` at mode 600 with a generated `EVERLIT_SECRET_KEY` (kept on re-install, since it decrypts stored secrets), and a hardened systemd unit (`NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full`, `Restart=always`). The API key comes from the environment or a hidden prompt, never a command-line argument. Steps that need Tailscale are optional, so a server without it still installs. `--dry-run` prints the plan.
- **`scripts/install.sh`** is POSIX sh and idempotent. It installs only what is missing (Node 22 from NodeSource, git, Docker from get.docker.com, mise for the `everlit` user, Tailscale with `--ssh`), then the package, then `everlit server install`. It re-execs with sudo when run from a file and needs `| sudo sh` when piped. `EVERLIT_PACKAGE`, `EVERLIT_SKIP_*`, `EVERLIT_PUBLIC_URL` and `EVERLIT_NO_SERVICE` exist for tests and unusual servers. It passes shellcheck (`pnpm lint:sh`, also in CI).
- **Pairing codes carry the host.** The dashboard shows `everlit login CODE@host` (HTTPS implied, other schemes kept), so the spec's one-line login needs no `--host`. The code part is still the hashed, one-time, short-lived secret; the host part is not secret.
- **The release check is a real server.** `pnpm e2e:server` installs the packed tarball with `install.sh` on a systemd Ubuntu 24.04 container, then drives it as an owner and a laptop would (setup, import, pairing, a session with carry-in, approvals, a laptop command, diff, memory, pull, report, restart). Its agent is a self-contained plugin module, so it needs no model or key. CI runs it.

## Consequences

- Upgrading is re-running install.sh on the server (or `EVERLIT_VERSION=<version>` for a specific one) and cli.sh on the laptop; config and keys survive.
- One package means the laptop also downloads the dashboard and host code (about 300 KB packed), which is small enough not to split.
- Sessions run as the unprivileged `everlit` user on the host; per-session containers stay planned for v0.2.
- The installer is served from the project site: `curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh`. The site's build copies `scripts/install.sh`, so there is one source of truth.
