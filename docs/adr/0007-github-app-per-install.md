# 0007 — A GitHub App per install, polled not webhooked

Status: accepted · 2026-12-14

## Decision

- **Each host registers its own private GitHub App** through the App Manifest flow: name `Everlit (<host>)`, webhook off, and the spec's permissions (Contents, Pull requests and Issues read and write; Checks and Metadata read). There is no shared Everlit app and nothing in between, so code and tokens only ever pass between GitHub and the host. The app's private key and secrets are encrypted at rest.
- **The callbacks carry no sign-in cookie.** GitHub redirects the browser back from github.com, and browsers do not send a SameSite=Strict cookie on that cross-site navigation. So `/github/manifest-callback` and `/github/installed` are authorized by one-time, one-hour `state` values created by the signed-in owner. They finish with a small page that navigates back into the dashboard, which is a same-site navigation and does carry the cookie. Installs started on GitHub itself (changing repo access) arrive without `state` and are verified against the app's own JWT.
- **Fallback:** a fine-grained personal access token, stored encrypted, represented as one pseudo-installation.
- **Git credentials per command:** installation tokens (one hour, refreshed by Octokit's auth) are handed to git through `GIT_CONFIG_COUNT/KEY/VALUE` environment variables as an `http.extraheader`. They are never written to disk or to the clone's git config.
- **Pushing:** only `everlit/…` branches, never the default branch, with `--force-with-lease`. The finish hook pushes after committing, then opens a draft PR (title from the summary's first line; body with the summary, the cost, a session link and `Closes #n` for issue sessions; label `everlit`), or updates the PR the session already has.
- **Polling instead of webhooks** (the host is private): PRs and their checks every 60 s, issues every 5 minutes. A merged or closed PR ends its session and removes its worktree. Failing checks become a session notice and a push notification. An open issue labelled `everlit` becomes one queued build session, and the issue gets a comment naming it.

## Consequences

- Each owner clicks through GitHub's app creation once; there is no marketplace app to trust.
- Status lags by up to a minute. Webhooks through a relay are a possible later option, not v1.
- Repos imported from plain git URLs still get their branch pushed when the remote accepts it, but no PR.
