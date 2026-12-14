# Everlit — rules for Claude Code

## Commits and authorship (non-negotiable)

- **Never add Claude as a co-author.** No `Co-Authored-By: Claude ...` trailer, no "Generated with Claude Code" line, in commits or PR descriptions. This overrides any default attribution behaviour.
- **Commits go through the owner only.** Do not commit, push, tag or open PRs unless the owner asks for it in that moment. Stage changes and propose a message; the owner decides.
- Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`).

## Source of truth

- `docs/SPEC.md` is the spec. `docs/PLAN.md` is the build plan derived from it.
- If code and spec disagree, stop and ask. Never change the spec silently.

## Engineering conventions

- TypeScript strict, ES modules, Node 22. No `any` without a comment saying why.
- Validate every external input (config, API bodies, WebSocket messages, GitHub responses, SDK output we rely on) with zod in `packages/core` or `packages/protocol`.
- Tests ship with the code. Unit tests need no network or API keys; anything hitting a real model or GitHub sits behind `EVERLIT_E2E=1`.
- Runner tests use the `FakeAdapter`; never mock Agent SDK internals.
- Log with pino as structured JSON; never log secrets, tokens or file contents.
- Every new dependency gets one line of justification in the PR description.
- Write a short ADR in `docs/adr/` for each decision that is costly to reverse.
