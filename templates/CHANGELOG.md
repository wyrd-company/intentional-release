# Changelog

This changelog covers the release chain template in [`release-chain/`](release-chain/), which adopters pin by commit in their `.toha.json`. The Intentional Release service has its own, in [`CHANGELOG.md`](../CHANGELOG.md) at the repository root.

## 0.10.0

### Breaking

- Add opt-in automated template updates (update-template.yml) in standalone scheduled and service-driven Interview UI modes (non-breaking opt-in feature bumped to 0.10.0 on the 0.x release train; existing repositories need no change)

## 0.9.0

### Breaking

- Sign the Windows programs in the GitHub Release with Azure Artifact Signing (Trusted Signing). Set windows_signing to azure-trusted-signing. No certificate or key is stored, checksums and packages are made from the signed files, and every signature is checked on Windows before anything is published.
- Choose the Linux runners. linux_runner runs the jobs that only read the repository, such as a Blacksmith runner, and control_plane_runner runs the jobs that hold write tokens, OIDC tokens or secrets. Both default to ubuntu-latest.
- Trace releases with OpenTelemetry. With otel_tracing, otel-trace.yml sends each completed release, promotion and abandonment to your collector as one trace, and your build, smoke and hook code can add spans. A collector that is down never holds or fails a release.
- Work beside Mergify and GitHub's merge queue. The release pull request and the Homebrew and Scoop pull requests take labels, homebrew_pull_request_merge_mode and scoop_pull_request_merge_mode can leave the merge to your own automation, and the required checks Release contents and Cargo config report on merge groups.

## 0.8.0

### Breaking

- Add Windows package manager publish targets (Scoop, WinGet, and embedded-binary Chocolatey), eliminate redundant Approve production double-approval on github-environment publish-only releases, and update the hook budget to 34 (33 with a deploy target).

## 0.7.0

### Breaking

- Add PyPI and NuGet publish targets with local reusable Trusted Publishing workflows (publish-pypi.yml and publish-nuget.yml), isolated local smoke tests, and a 13-slot reserved reusable-workflow budget (37 hooks without a deploy target, 36 with one).

## 0.6.1

### Fixes

- Keep Renovate off the Node.js version in the generated workflows through the generated preset, `.github/intentional/renovate.json`. If you extend the preset, remove your own copy of that rule.

## 0.6.0

### Breaking

- Replace cloudflare_worker with deploy_target (none, cloudflare-worker, cloudflare-static-assets, github-pages) with automatic Toha --update migration, add GitHub Pages build/smoke/deploy workflows, and add the pre-deploy infrastructure stall gate and lease helpers.

## 0.5.11

### Features

- Expose the draft GitHub Release link and release notes in the Intentional Release approval check run, pass them from release.yml on the service approval path, and send an optional approval-wait webhook notification when a release pauses for production approval.

### Fixes

- Guard Homebrew formulas, GitHub Action major tags, GHCR tags, and Dev Container Feature tags against rollback when re-running older releases; disable artifact-metadata storage records on GHCR attestations; derive Cargo toolchain versions from the installed toolchain output and upgrade the shared Cargo pin to 1.101.0; align Homebrew unit validation and rehearsal guidance; and harden npm publishing and Cloudflare Wrangler workflows against ambient configuration and secret files.
- Skip moving floating major tags for github-action-major-tag on 0.y.z releases and reject 0.y.z github-action-major-tag plans in the approval service, matching ghcr and devcontainer-feature.
- Exclude internal GHCR and Dev Container Feature descriptors from public GitHub Releases, include all carried release units' notes, and bind npm and crates.io OIDC publishing jobs to the configured GitHub approval environment.

## 0.5.10

### Fixes

- Renovate no longer pins the Arch Linux, Debian and Fedora images that the Linux package tests run on, when your configuration extends the generated preset. The tests keep using the current images.

## 0.5.9

### Fixes

- The release now fails when an AUR package's install script fails. pacman reports success in that case, so the check after publication used to pass.

## 0.5.8

### Features

- Publish Linux packages through an action you choose. The release chain tests staged packages on Debian and Fedora, then waits for your APT, RPM and AUR packages to install before completing the release. The interview now accepts up to 39 release hooks (down from 40), or 38 with a Worker (down from 39).

## 0.5.7

### Features

- Release npm launchers with platform packages. A custom npm build recipe can receive the GitHub Release's built files and put those exact programs in platform packages. The npm smoke test now always installs through the stand-in registry using npm and pnpm, and the old npm stand-in question is gone. The run reports any untested platform package and waits for npm to serve the platform packages before it publishes their launcher.

## 0.5.6

### Features

- Deploy a static site, such as one Astro builds, through the Cloudflare Worker target. Its Wrangler configuration names the built files and no script, and the site's own not-found page answers every missing address.

## 0.5.5

### Features

- Publish selected npm packages from multiple release units. Each package ships at its own unit’s version, and a release publishes only the packages of the units it carries.

## 0.5.4

### Features

- Publish a Homebrew formula that installs an npm package of the same release: the formula action gets the packed tarballs, the smoke test installs from them, and the tap is updated once npm serves the package.
- Publish the Homebrew formula through a pull request, with auto-merge when the tap allows it, for a tap whose rules refuse direct pushes to its default branch.

### Fixes

- Publish the Homebrew formula from a repository that is its own tap. The publisher checked out the release's tag instead of the default branch, and failed.

## 0.5.3

### Fixes

- Fail Windows release smoke tests and rehearsals when an extracted executable needs the Visual C++ Redistributable.
- Check pull requests for Cargo configuration that would block crates.io publishing.

## 0.5.2

### Features

- Choose whether to keep build-staged files on a GitHub Release without the github-release publish target. The default still removes the staged files.

## 0.5.1

### Features

- Publish a GitHub Release for every completed release. When a release does not carry the github-release target, the chain now deletes the staged files from the draft and makes it public with its notes, once every publish target and release hook has succeeded. A release of several release units shows each one's notes under its own heading. GitHub's Latest label stays with the release unit that has it. The announcement action always receives the GitHub Release's address in release-url.

## 0.5.0

### Breaking

- Deploy a Cloudflare Worker through ordered environments, verify each deployment and gate production with GitHub or service approval. Worker deployments reserve one reusable workflow slot, reducing the release hook limit from 40 to 39 when enabled.

### Fixes

- Stage partial releases when a configured GitHub Release or container image target is omitted.

## 0.4.1

### Fixes

- Allow larger npm packages through the local registry smoke test.

## 0.4.0

### Breaking

- Add the devcontainer-feature publish target, which stages a Dev Container Feature and its collection metadata on ghcr.io, passes both digest-pinned references to your Feature smoke action, tags the verified Feature digest with the release version on publish, and moves floating tags and the collection metadata latest tag on stable releases when floating tags are enabled. With seven built-in publishers, the maximum number of release hooks is now 40 (down from 41). The ghcr and devcontainer-feature targets can also follow npm: the chain then packs the npm packages first, hands your build action the exact tarballs with their SHA-256 and SHA-512 digests, and publishes the image or Feature once npm serves the packages.

### Features

- Choose a custom npm build action and Node.js version in the release chain interview.

## 0.3.0

### Breaking

- Declare the release-chain template's version in template.yml so Toha records template_version in .toha.json and refuses accidental downgrades on update. Adopting or updating this template now requires Toha 0.6.0 or later.
- Add the ghcr publish target to build and push a candidate container image to ghcr.io, attest its build provenance on public repositories, smoke test it by digest, and tag that exact verified digest on publish without rebuilding; support ghcr targets in the approval service. With six built-in publishers, the maximum number of release hooks is now 41 (down from 42).
- The setup list no longer walks you through moving from the retired service chain. If your Toha record still has a level answer, use release-chain 0.2.0 for the move before updating to this version.

### Features

- Add optional GitHub environment and Intentional Release service approval paths to the release-chain template.
- Allow adopting the release-chain template with no publish targets (for repositories that only tag releases, deploy through release hooks, or announce), omitting smoke.yml when no targets are chosen.

## 0.2.0

### Breaking

- Every repository renders the standalone chain, and the interview asks no accountability level and no reach question: an answers document that names reaches_users, reaches_pipelines or reaches_accounts is refused, and an update drops them from the record. A repository an earlier version rendered on the service chain moves to the standalone chain in its next update, and the update's setup list gives the move in order: add release.yml as each crate's trusted publisher, disable version.yml, confirm by hand that the service chain has no release active or queued and no run of its workflows waiting, merge and remove any run-<hook>.yml and service-chain action the update leaves, set up the in-flight mark's branch rule and retention, add release.yml as each npm package's trusted publisher, enable version.yml again, and once the first release has published, uninstall the Intentional Release GitHub App and remove what only the service chain used.
- The interview allows at most 42 release hooks for every repository, whatever its targets, and refuses a 43rd: a release's run can call at most 50 reusable workflows, and its build, smoke test, five publishers and announcement take eight of them. A repository with 43 or 44 hooks names fewer when it applies the template again.
- The Homebrew tap push now authenticates with an Actions secret named FORMULAE_PUBLISH_KEY instead of HOMEBREW_TAP_DEPLOY_KEY. Before the next release, set FORMULAE_PUBLISH_KEY in the repository or share it from the organization; HOMEBREW_TAP_DEPLOY_KEY is no longer used.

### Features

- On the standalone chain, version.yml cuts a release after CI succeeds, or when the release before it ends, and starts its run: the release's tags, the in-flight mark intentional-release/in-flight and the run's cut record refs/intentional-release/cut/<run ID> land in one atomic push, and the start job dispatches release.yml at the release's tag with its plan, links the run and deletes the record. While a release is in flight, a cut tags nothing and names the release and its run; intents that merge meanwhile go into the next release.
- Run release hooks and announcements on the standalone chain, and let a maintainer abandon a release so the next one can start.
- On the standalone chain, carry each release in one run of release.yml: it claims the release, builds it once in build.yml with build provenance in a public repository, smoke tests and publishes each target in called workflows that check their files against the build's digests, and ends the release. Retry a failed release with Re-run failed jobs.
- On the standalone chain, publish to npm and crates.io in the release's run: build.yml stages the npm tarballs and crates, smoke.yml tests them, and publish-npm.yml and publish-crates-io.yml publish them through trusted publishers that name release.yml. Each registry's publish ends only once the registry serves the version with the staged bytes, read every five seconds for up to ten minutes, so release hooks, the announcement and the end of the release can install what was published. Crates publish in dependency order, each served before the next. Re-run failed jobs never publishes a version twice: a version the registry lists with the staged bytes, or refuses as already published, counts as published.
- A release chain that publishes to Homebrew now rehearses the formula on pull requests and weekly: it writes the formula from the rehearsal's own archives, then installs and tests it with brew on the runners the release's smoke test uses, so a broken formula fails before a release publishes it. A formula that downloads from outside the GitHub Release is written but not installed or tested.
- Derive the release chain from the publish targets and render a standalone plan and setup for GitHub Releases, Homebrew taps and GitHub Action major tags.

### Fixes

- Check that the candidate branch exists and its workflow files match the merge preview in the standalone Release contents check.
- On the release pull request route, the setup list says that in an organization the organization's Actions setting Allow GitHub Actions to create and approve pull requests must allow it before the repository can turn it on.

## 0.1.0

The template's first version, written from the repository's history up to 2026-12-12. It renders the Tracked level of the accountability ladder, and needs Toha 0.5.1 or later.

### Features

- Apply the template with Toha to a repository that versions its releases with the Intentional CLI. The interview reads the release model, `.intentional/release-model.json`, and asks where people get each release unit: a GitHub Release, crates.io, npm, Homebrew or a GitHub Action's major tag. It asks about the builds and their runners, the repository's CI workflow and whether the default branch requires pull requests, and refuses answers the plan or GitHub would reject.
- The interview writes the release plan, `.github/intentional/plan.json`, which Intentional Release follows for each release and which is validated against the plan data schema. It also writes the chain's workflows and actions, and lists the setup your answers call for, such as the GitHub App to install, the secrets and environments to create, and the branch rules to set.
- `version.yml` cuts a release after your CI workflow succeeds on a push to the default branch. It applies the pending change intents with `intentional apply`, lands the version commit, tags it with `intentional tag --plan`, and reports `ReleaseStarted` with the release plan, which opens the release in the service. The version commit goes straight to the default branch, or through a release pull request on `intentional-release/next` when the default branch requires pull requests. A rerun of a cut recovers it when the cut's record, the branch `intentional-release/cut/<run ID>`, remains and the planned tags on the remote still point at the recorded commit, and then reports the release instead of cutting again. The report deletes the record. You can name a command, such as `cargo update --workspace`, that `version.yml` runs after `intentional apply` to bring a lockfile up to date, and the version commit carries what it changes.
- On the release pull request route, the chain keeps the branches GitHub needs to let the workflow token tag a commit that is no longer the tip of the default branch: the candidate marker, `intentional-release/candidate`, and an anchor branch for a release with a GitHub Action major-tag target, under `intentional-release/anchor/`. The interview offers a `Release contents` check, `release-contents.yml`, which fails the release pull request's merge preview when a change intent is still pending or its workflow files differ from the candidate marker's. It holds the merge only when you require the check and an up-to-date branch in the default branch's rules, as the setup list says.
- `release.yml` verifies the release with `intentional verify`, builds the tagged commit once, and stages each build's files on the release's draft GitHub Release with their SHA-256 digests. It refuses two builds that write the same file name, and stages only when every build wrote its files. For each build you name an archive for, the chain extracts the archive before its smoke test with the tools the runner's operating system provides.
- `smoke.yml` tests the staged files before anything is published: the GitHub Release's builds on their own runners, npm packages through a stand-in registry, the crates, the Homebrew formula and the Action.
- Publish workflows for each target the interview names. `publish-github-release.yml` publishes the staged GitHub Release, `publish-npm.yml` and `publish-crates-io.yml` publish with the workflow's identity and no stored registry token, `publish-homebrew.yml` pushes the formula to your tap and, when another product has committed to the shared tap first, rebases its one formula commit onto the tap's newer tip and pushes again, up to five attempts, and `publish-github-action-major-tag.yml` moves the Action's major tag for stable releases. `publish-crates-io.yml` refuses a Cargo configuration in the checkout. `announce.yml` calls an announcement action of yours with the release's tag, its release notes and, when the release publishes to a GitHub Release, that release's URL, and `abandon.yml` abandons a release by hand.
- Your own workflows run as release hooks. The interview names each hook and the template writes a `run-<hook>.yml` that checks with the service, then calls your workflow at the release unit's tag, handing it only the secrets you named. Your workflow must accept `workflow_call` with no required input, and drop its tag, create and release triggers. The cut refuses a hook workflow that does not, and warns about other workflows that start on a tag or a release, which the chain's tags leave idle.
- For a repository with a GitHub Release target, the interview offers `rehearse.yml`, on by default. It builds and smoke tests every GitHub Release build on its own runner, on pull requests, on each push to the default branch the interview names, and every Monday, so a broken build or runner image fails before a release depends on it. A fork's pull request is not rehearsed. You can limit pull requests and pushes to paths you name; the chain's own files and local build and smoke actions always rehearse, and the Monday run has no path filter.
- At the Tracked level, each job that does a step's work first asks the service whether it is the run the service started, and each workflow ends with a report job that sends the step's result. A job that fails or is stopped links the Intentional Release check on the release's commit, where Retry is.
- The chain records the Intentional CLI it uses in `.github/actions/intentional/action.yml`, a Toha user section that template updates keep. The install action refuses a CLI that is not a stable release inside the template's compatibility line, 0.6, and at least 0.6.3, or whose tag, recorded commit and published release attestation do not agree, and passes the release's archive digest to the Action. The template also writes a Renovate preset that moves the pin within that line once you extend it, as the setup list describes.
