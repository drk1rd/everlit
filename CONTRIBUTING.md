# Contributing

Thank you for helping. Everlit is small and early, so a short conversation first saves everyone time: for anything bigger than a fix, open an issue describing the problem and the change you have in mind.

## Ground rules

- **The spec is the source of truth.** [docs/SPEC.md](docs/SPEC.md) describes what Everlit does. If a change makes the code and the spec disagree, the pull request updates the spec too and says why.
- **Decisions that are costly to reverse get a short record** in [docs/adr](docs/adr).
- **Tests ship with the code.** Unit tests need no network and no API keys. Anything that calls a real model or GitHub sits behind `EVERLIT_E2E=1`. Session runner tests use the `FakeAdapter`; do not mock Agent SDK internals.
- **Validate every external input** (config, API bodies, WebSocket messages, GitHub responses) with zod, in `packages/core` or `packages/protocol`.
- **Never log secrets, tokens or file contents.** Logs are structured JSON through pino.
- **New dependencies** need a one-line reason in the pull request.
- TypeScript strict mode and ES modules. No `any` without a comment saying why.

## Setup

You need Node.js 22 or newer and pnpm.

```bash
pnpm install
pnpm build
pnpm test
pnpm lint
```

`node apps/cli/dist/host.js --dev` runs a local host with a scripted fake agent at http://127.0.0.1:7420. The [README](README.md#development) lists the other checks: the dashboard in Chromium, the full server install in Docker, and the opt-in real-model and login-service tests.

## Pull requests

- One change per pull request, on its own branch.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`.
- Describe what changed, why, and how you checked it. If you touched the dashboard, include a screenshot.
- `pnpm build`, `pnpm test` and `pnpm lint` must pass; CI runs them along with the dashboard and server install tests.

## Reporting bugs

Use the bug report form in [issues](https://github.com/drk1rd/everlit/issues/new/choose). `everlit doctor` and `everlit doctor --server` print most of what we need. Remove tokens, keys and anything private from logs before you paste them.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.
