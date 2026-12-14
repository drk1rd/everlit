# Security

Everlit holds your code, a GitHub App key and a line into your laptop, so security reports matter a great deal to us.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**. Include what you found, how to reproduce it, and the version (`everlit --version`).

We will acknowledge the report, keep you informed while we fix it, and credit you in the release notes unless you would rather not be named.

## Supported versions

Everlit is at v0.1. Fixes go into the latest release; please upgrade before reporting.

## How Everlit is meant to be secure

The [README](README.md#security) and the spec's [security model](docs/SPEC.md) describe the design: no public ports, owner-only sign-in, a laptop allowlist the host cannot change, agents confined to their own branch, encrypted secrets, and spending caps. A report that shows any of these can be bypassed is exactly what we want to hear about.
