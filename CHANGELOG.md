# Changelog

## 0.2.0 (2026-12-14)

- **Session containers.** A repo with a `devcontainer.json` (or `container: <image>` in env.yaml) runs each session in its own container: the agent, its commands and setup run inside, with only the worktree, the repo's git data and caches mounted. Glibc images; falls back to the host with a warning when Docker or the image cannot be used.
- **Agent presets.** `- { preset: codex }`, `gemini`, `opencode` and `copilot` in config.yaml. Keys for other agents go in everlit.env.
- **The dashboard without Tailscale.** `everlit server public on|off|status` publishes a restricted, sign-in-only copy of the dashboard through Tailscale Funnel.
- **Windows.** The laptop daemon is registered from a task definition with no time limit (tasks made with `schtasks /SC ONLOGON` stop after 72 hours) and runs under a small supervisor that restarts it if it dies, which Task Scheduler does not. The build now works on Windows, and CI installs the daemon as a real logon task, runs a session's command through it, kills it and watches it come back.
- **Demo.** A recorded session (`pnpm demo`) in the README and on the website.
- **Fixes:** a session waiting on an approval or a reply shows as needing you everywhere; approvals are stored after the tool call that led to them; setup in a repo without a lockfile no longer commits one; flaky tests made deterministic.
- **CI:** current Actions, Dependabot and CodeQL.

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
