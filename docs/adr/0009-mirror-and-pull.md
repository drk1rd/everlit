# 0009 — The live mirror (Mutagen) and everlit pull (bundles)

Status: accepted · 2026-12-14

## Decision

- **Mirror:** `everlit open` creates one Mutagen sync session per Everlit session. The laptop folder `~/everlit/<repo>/<session>` is alpha, and the host worktree over Tailscale SSH as the `everlit` user (`config.yaml` `mirror.ssh_user` / `ssh_host`) is beta. It runs `two-way-safe`, ignores VCS (and `.git`, `node_modules`, `.venv`, `target`, `.next`, `dist`, `.turbo`, `.cache`), and is labelled `everlit-session=<id>`. `.git` stays on the host, and your own clone is never touched by the mirror. On a loopback development host the beta is a local path.
- **Conflicts on the session page:** Mutagen runs on the laptop, so the hands daemon reads `mutagen sync list` every 10 s and reports each mirror's status and conflicts to the host. The host keeps the latest report per session, shows it on the session page, and adds a notice for each new conflicting path (once).
- **Cleanup:** when the daemon learns a mirror's session ended (merged, closed, cancelled or gone), it terminates the sync and deletes the mirror folder. The host cannot reach into the laptop to do this, so the laptop does it itself.
- **Pull without GitHub:** `everlit pull` downloads a git bundle of the session's branch from the host over the authenticated API, fetches it into `refs/remotes/everlit-sessions/<name>` (not `refs/remotes/everlit/…`, which would make `everlit/<name>` ambiguous with the local branch), and checks out `everlit/<name>`. If the agent has uncommitted work, the bundle's head is a snapshot commit built with a temporary index, so the session's own branch and index are untouched. Pull says so, and pulling again later gets the final commits. The laptop sends its HEAD as `have` to keep the bundle small. Pull refuses to switch branches over uncommitted changes unless `--force`.

## Consequences

- The mirror needs Mutagen on the laptop and SSH (Tailscale SSH) to the host; `everlit doctor` checks for Mutagen. Pull needs neither, and works for repos that are not on GitHub.
- A snapshot commit is not on the session branch; anyone who pulls mid-session gets a moment-in-time copy.
