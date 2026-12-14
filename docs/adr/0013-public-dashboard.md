# 0013 — The dashboard without Tailscale

Status: accepted · 2026-12-14

## Decision

- **Opt-in, off by default.** `everlit server public on` (as root) sets `public.enabled` in config.yaml, publishes `127.0.0.1:<public.port>` with Tailscale Funnel on port 8443 of the machine's tailnet name, and restarts the service. `off` reverses it. The tailnet dashboard on port 443 stays private.
- **A restricted copy of the app** serves the public port. It has the dashboard and the browser API behind sign-in, and refuses outright, before authentication: the laptop daemon's socket, device pairing, first-run owner setup, GitHub's redirects, previews, bundles and mirrors. Device tokens are ignored there; only a signed-in browser's cookie counts. Cookie writes must come from the public origin.
- **It cannot be turned on before the owner exists,** so nobody on the internet can claim an unclaimed host.
- **Sign-in** is the same (passkey, or password and an authenticator code, rate limited). Passkeys work on both addresses: same hostname, so the same relying-party id; the public origin is accepted as a second expected origin.

## Consequences

- The sign-in page is reachable from the internet while it is on; the security of the dashboard then rests on the owner's password and authenticator, or passkey. The command says so when it turns the surface on.
- Laptops, pairing and previews still need Tailscale. A phone without Tailscale can watch, steer and approve, which is what it is for.
- Funnel must be allowed for the machine in the tailnet's access controls.
