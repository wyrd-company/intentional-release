# Changelog

This changelog covers the Intentional Release service, the Cloudflare Workers in `src/` that run at release.intentional.foo. The release chain template has its own, in [`templates/CHANGELOG.md`](templates/CHANGELOG.md).

## 0.3.7

### Features

- Add release fan-out webhook, OIDC template-update endpoints, RepositoryTemplateUpdates Durable Object, and GitHub OAuth Interview UI

## 0.3.6

### Features

- Trace approval requests, waits, decisions and dispatches with OpenTelemetry, in the same trace as the release's workflows. Set OTEL_EXPORTER_OTLP_ENDPOINT to turn it on.

## 0.3.5

### Features

- Validate release-approval/4 plans for Scoop, WinGet, and Chocolatey publish targets while preserving v1, v2, and v3 schema immutability.

## 0.3.4

### Features

- Validate release-approval/3 plans with PyPI and NuGet publish targets, PEP 503 and case-insensitive NuGet package uniqueness, and publish-pypi.yml and publish-nuget.yml workflow bindings while remaining backward-compatible with v1 and v2.

## 0.3.3

### Features

- Accept github-pages deploy plans, optional smoked:github-pages steps, and github-pages.tar.gz staged archives in the v1 approval service and Check Run summary.

## 0.3.2

### Features

- Expose the draft GitHub Release link and release notes in the Intentional Release approval check run, pass them from release.yml on the service approval path, and send an optional approval-wait webhook notification when a release pauses for production approval.

### Fixes

- Skip moving floating major tags for github-action-major-tag on 0.y.z releases and reject 0.y.z github-action-major-tag plans in the approval service, matching ghcr and devcontainer-feature.

## 0.3.1

### Features

- Accept approval requests for releases that publish Linux packages. The approved plan keeps the packages, architectures and repositories the release publishes to.

## 0.3.0

### Breaking

- Deploy the approval service with an explicit staging or production Wrangler environment. The new read-only GET /health endpoint reports the serving Worker version and release tag.

### Features

- Approve staged Cloudflare Worker releases from GitHub, with the Worker release tag, verified environments and pending production deployment shown in the release check.

## 0.2.1

### Features

- Accept approval requests for releases with devcontainer-feature publish targets.

## 0.2.0

### Breaking

- Replace the four legacy service-chain Workers and queue with the single approval-only intentional-release Worker serving POST /v1/approvals, POST /v1/approvals/abandon, and POST /webhooks/github with fail-closed account allowlist enforcement, request body size caps, OIDC workflow binding, write-ahead dispatch recovery, and Intentional Release check-run synchronization.

### Features

- Add the ghcr publish target to build and push a candidate container image to ghcr.io, attest its build provenance on public repositories, smoke test it by digest, and tag that exact verified digest on publish without rebuilding; support ghcr targets in the approval service. With six built-in publishers, the maximum number of release hooks is now 41 (down from 42).

## 0.1.0

The service's first version, written from the repository's history up to 2026-12-12. It follows Tracked releases; a Gated release waits at its approval gate, which nothing opens yet.

### Features

- The service runs at release.intentional.foo as four Cloudflare Workers, ingress, webhook, consumer and state, joined by a queue and Durable Objects. The Deploy workflow deploys it from `main`, the Worker that owns the Durable Objects first, and refuses a run whose commit is no longer the head of the branch.
- A workflow reports a release event with `POST /v1/events`, signed in with its GitHub Actions OIDC token. The service queues the event only from a repository registered with the Intentional Release GitHub App, checks it against the release messages specification, `docs/specifications/release-messages.yml`, and accepts `ReleaseStarted` only from `version.yml` on the repository's default branch.
- The GitHub App's webhook, verified by its signature, registers a repository when the App is installed on it or added to it, and drops the registration when the App is removed.
- Each release runs as a saga that the service starts when it receives `ReleaseStarted` with the release plan. The service sends the first step's workflow dispatch when its gates are open, waits for each step's report, starts the steps that follow it, and reminds itself, at doubling delays, to look at a step that has not reported and at a gate that still waits. A step fails on evidence: the workflow reports a failure, or GitHub shows the run failed, was cancelled or never started. A dispatch whose answer was lost is sent again, up to two more times.
- An Intentional Release check on the tagged commit shows each step's state. Its Retry button runs a failed step again without starting the release over. It re-runs the failed jobs of the step's run for 30 days after the run, and dispatches the step again once that window has passed or when the step has no run to re-run. A release hook's Retry re-runs every job of its run, so its verification job asks again. When a build's report was lost, Retry looks for the report in the build's existing run and keeps the build, and never dispatches the step again, because a new dispatch would build again. Its Abandon button ends the release. The webhook accepts a button only from a person with write access to the repository. When GitHub cannot run a lost build report again, the check offers only Abandon.
- `POST /v1/dispatch-verification` answers a job that asks whether it may do its step's work. It says to go only for the run and attempt the service recorded for that step, so a run started by hand, or re-run directly in GitHub, stops before it does anything.
- The service waits until each publish target serves a release before it starts the steps that follow. It reads crates.io, npm, the GitHub Release, Homebrew and a GitHub Action's major tag, compares a crate's checksum and an npm tarball with the digest staged for the release, and gives each check 10 seconds. It caps the bytes it reads from the crates.io index, npm metadata and npm tarballs. A different crate on crates.io holds the steps that wait on it and the announcement.
- A repository's releases are ordered in a release index, one Durable Object for each repository. A release supersedes an older open release when it carries every one of that release's release units at a newer version, unless the order gate already refuses it. The order gate holds the steps that promote a release, its publish steps and its hooks, until each earlier release that carries one of its release units has ended and has no release run still in progress, and refuses the release when an earlier release carries the unit at a newer version.
- A repository's own workflows run as release hooks, steps of the release behind the same gates as a publish step. At the Tracked level a hook is settled from the run and attempt the service authorized: it reads that attempt's own jobs and accepts the hook's report only from that run and attempt.
- A message the service has to send is written to storage with the state that produced it and sent to the queue from there, so what the queue cannot take is sent again later. Messages without a delay go before reminders. When GitHub rate limits a dispatch, the service defers it by the time GitHub names, up to a limit, and logs the deferral.
- The release messages the workflows and the service exchange are specified in `docs/specifications/release-messages.yml`, with a JSON Schema that the service's validators are built from.
- The Intentional Release design documents record the service concept, its release orchestration, its repository trust model, the features, the terms and the assumptions the design rests on, with the spikes that checked them.
