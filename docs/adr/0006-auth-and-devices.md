# 0006 — Sign-in, devices and the client protocol

Status: accepted · 2026-12-14

## Decision

- **One owner.** The first visit creates the owner, with either a passkey (WebAuthn, `@simplewebauthn/server`; the relying party id is the hostname of `public_url`) or a password plus TOTP. Password setup is two steps: the TOTP secret is handed out first, and the account is created only once a valid code proves the authenticator app has it. A second owner is refused.
- **Passwords** use scrypt (N=2^15, r=8, p=1, per-password salt). **TOTP** is RFC 6238 (SHA-1, 30 s, 6 digits, ±1 step), written directly against Node's crypto and checked against the RFC vectors. TOTP secrets are encrypted at rest.
- **Browsers** get a random 32-byte cookie token (HttpOnly; Secure whenever `public_url` is https; SameSite=Strict; 14 days), stored only as a hash in `web_sessions`, and a `browser` device row so each browser can be seen and revoked on Devices. Cookie-authenticated writes, and cookie WebSocket upgrades, must come from the dashboard's own origin.
- **Laptops** pair with a one-time, 10-minute, 8-character code (no ambiguous characters) made on the dashboard. `POST /v1/devices/pair` exchanges it for a 32-byte device token, shown once and stored hashed.
- **Revocation is immediate:** revoking a device clears its token hash and its browser sessions, so the next request fails. The host also closes that device's open sockets (close code 4401), and the heartbeat re-checks every connection.
- **Rate limits:** 10 sign-in or pairing attempts per IP per 15 minutes.
- **Client protocol:** `subscribe { session_id, from_seq }` replays stored events synchronously, then marks the subscription with its last seq. Because the replay is synchronous on Node's single thread, no event can fall between history and live. Each connection tracks the last seq it was sent, so nothing is sent twice. Live-only `text_delta` events carry `live: true`.
- **Everything is scriptable:** each socket action has a REST equivalent (`/messages`, `/interrupt`, `/mode`, `/approvals/:id`).

## Consequences

- There are no recovery codes in v1. An owner who loses both the passkey and the TOTP device resets access on the server (an `everlit doctor` reset command comes with P12).
- Passkey verification is covered by the dashboard's Playwright run with a virtual authenticator (P7). Password plus TOTP is covered end to end by API tests.
