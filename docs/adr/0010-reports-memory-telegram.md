# 0010 — Morning report, project memory and the Telegram bot

Status: accepted · 2026-12-14

## Decision

- **Morning report.** Every day at `report.send_at` in `report.timezone` (DST-aware), the host writes a report for the time since the last one (or the last 24 hours). It covers: what finished and which PRs are ready, what needs a decision (waiting sessions and pending approvals), what waited on the laptop, what failed, what is still running or queued, and the cost. It is stored in `reports`, shown on Home and Reports, pushed to browsers, and sent to Telegram if linked. Changing the time in Settings re-plans the next one. **Send now** is available on the dashboard, as `everlit report`, and as `/report` in Telegram.
- **Project memory.** Lessons come from the `## Lessons` section the Everlit rules ask every agent to end with (up to 3 per finish). They are stored in `memory_notes` and rendered (newest 60) into the repo's `memory_md`, which every new session's first message includes. The owner can edit it on the Repo page.
- **Telegram (optional).** Set `TELEGRAM_BOT_TOKEN`; the bot uses long polling, so nothing needs to reach the host.
  - **Linking:** Settings gives a one-time, 15-minute code and a `t.me/<bot>?start=<code>` link. The first chat to send it becomes the only chat the bot obeys; every other chat is ignored apart from a pointer to Settings.
  - **Alerts:** approvals, questions, laptop waits, finished and failed sessions. Approvals carry Approve and Deny buttons that go through the same approval path as the dashboard (`decided_via: telegram`), and answering twice is harmless.
  - **Replies:** replying to any session message sends that session a message.
  - **Commands:** `/new <repo> <prompt>`, `/status`, `/sessions`, `/cancel <session>`, `/report`, `/help`.
  - Messages are plain text (Markdown links become their text), split under Telegram's 4096-character limit.
- **Shutdown hardening found while testing:** the scheduler ignores kicks after it stops. Runner shutdown waits for sessions that are starting and for each event pump to finish its current event (capped at 10 s), so nothing touches the store after it closes.

## Consequences

- Reports describe sessions by their final summary line, so the quality of the report follows the agents' summaries.
- Telegram alerts mean session names and short prompts reach Telegram's servers; owners who do not want that leave Telegram unlinked.
