# Changelog

## 0.1.0 (2026-12-14)

The first release: everything in the v1 spec ([docs/SPEC.md](docs/SPEC.md)), apart from native phone apps, which are not in v1.

- **Host** (`everlit-host`): sessions as event streams with gap-free replay; a queue with parallel limits, "tonight", budgets and a daily cap; sessions that wait without failing (approvals, questions, laptop); restart recovery; owner sign-in with a passkey or password plus TOTP; device pairing and instant revocation.
- **Agents:** Claude through the Agent SDK (plan and build modes, interrupt, resume, policy-driven approvals, API key scrubbed from tool commands); any Agent Client Protocol agent; plugin modules; a conformance kit for adapters.
- **Project environments:** detected from lockfiles, runtimes through mise, services through Docker Compose on per-repo ports, shared package caches, per-session port blocks, encrypted secrets for tool commands only, Fix with agent.
- **CLI** (`everlit`): carry-in of branch, unpushed commits and local changes; a full-screen session; reattach with history; `new`, `ls`, `status`, `logs`, `stop`, `cancel`, `import`, `open`, `pull`, `report`, `doctor`, `server install`.
- **Dashboard:** every page, live, phone-first, installable, web push, Preview links for dev servers.
- **GitHub:** a per-install GitHub App through the manifest flow (or a fine-grained token), import from a list, draft PRs labelled `everlit`, polling for merges, checks and `everlit` issues.
- **Laptop hands:** a daemon with its own allowlist and audit log, parking while the laptop sleeps, service install on macOS, Linux and Windows.
- **Mirror and pull:** a live Mutagen mirror per session with conflicts on the session page; `everlit pull` through git bundles, including uncommitted agent work.
- **Reports, memory and Telegram:** a morning report at your time, lessons carried into the next session, an optional Telegram bot with approve buttons and commands.
- **Install:** `install.sh` for Ubuntu 24.04 and `everlit server install` (systemd, Tailscale Serve), checked end to end on a real systemd server by `pnpm e2e:server`.
