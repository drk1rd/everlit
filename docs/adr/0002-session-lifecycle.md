# 0002 — Session lifecycle, waiting without failing

Status: accepted · 2026-12-14

## Context

The spec names session states (Running, Waiting, Ready for review, Failed) and says a waiting session frees its slot, but the diagram did not survive into the text. Laptop-only steps must "park, without failing" while the laptop sleeps, and approvals can be answered hours later from a phone.

## Decision

States: `queued → starting → running ⇄ waiting → ready_for_review → merged | closed`, plus `failed` and `cancelled`. `waiting` carries a reason: `approval`, `question` or `laptop`. Only `starting` and `running` hold a runner slot. The state machine lives in `@everlit/core` and the store refuses illegal moves.

- **Hold, don't fail (D3, D4).** A permission request or a laptop call is a promise the runner keeps open. The agent sees one slow tool call, not an error it might work around.
- **Approvals and questions** keep the slot for `approval_timeout_minutes` (so an owner who is watching answers without another session jumping in), then the session moves to `waiting` and frees the slot. Approvals stay pending until answered or the session ends.
- **Laptop calls** move the session to `waiting: laptop` at once and back to `running` when the laptop says hello.
- **Questions** (plan mode, an explicit question, or after an interrupt) close the agent process after the timeout; a reply resumes the same conversation by agent session id.
- **Turn ends in build mode** mean the work is done: the finish hook commits, summarizes, pushes and opens or updates the PR, and the session moves to `ready_for_review`. A new message moves it back to `running` in the same conversation (this is also `retry`).
- **Budget or turn cap** reached: the agent is closed and the session is `failed` with the reason; the owner can raise the cap and retry.
- **Host restart (D6):** `starting`, `running` and `waiting` (approval or laptop) sessions go to the front of the queue and resume their conversation; pending approvals expire. Sessions parked on a question stay parked.

## Consequences

- One rule covers interactive and unattended sessions; there is no separate "interactive mode".
- A long-held approval keeps an agent process alive; that is the price of resuming with no lost context. Questions, which can wait days, release the process instead.
