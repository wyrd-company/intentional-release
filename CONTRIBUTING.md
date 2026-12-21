# Contributing to Intentional Release

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/intentional-release/issues) to report a bug or propose a change. For a bug, include the steps to reproduce it and what you expected to happen.

## Setting up

Use the Node.js version in [.node-version](.node-version), Python 3.11 or later, [Task](https://taskfile.dev/installation/) 3.55.0, [uv](https://docs.astral.sh/uv/getting-started/installation/), and the tools the release chain template's tests run: [Toha](https://wyrd.foo/docs/toha/install/) 0.6.0, [actionlint](https://github.com/rhysd/actionlint) 1.7.12, [ShellCheck](https://github.com/koalaman/shellcheck) 0.11.0, [yq](https://github.com/mikefarah/yq) 4.54.3, jq, Git, and [rustup](https://rustup.rs/) with the Cargo pinned under `data.cargo_version` in the [template data](templates/release-chain/template.yml), with which the registry publisher tests package and publish crates to a fixture registry. Install Corepack separately because Node.js 26 no longer bundles it. Corepack reads the pnpm version from [package.json](package.json). Task uses uv to run the pinned Markdown and YAML tools.

Run the lint tasks in a Linux environment if you use an Intel Mac or native Windows on ARM64. The lint tasks require prebuilt Python wheels, and the pinned versions of Ryl and rumdl lack wheels for Intel Macs and Windows ARM64, respectively.

Install the Intentional version pinned under `data.intentional.version` in the [template data](templates/release-chain/template.yml), from the GitHub Releases of `data.intentional.repository`. Check the archive with `gh release verify-asset <version> <archive> --repo <repository>`, which verifies the release's attestation of it, and put the binary on `PATH`.

```sh
npm install --global --ignore-scripts corepack@0.37.0
corepack enable
task setup
```

Install [Lefthook](https://lefthook.dev/installation/) and run `task hooks:install` to enable formatting and lint checks before commits and validate commit subjects.

## Making a change

Create a branch from the branch your pull request will target and use [Conventional Commits](https://www.conventionalcommits.org/). In the pull request, describe the change, link the issue it serves and include the checks you ran.

Every change a user of the service or the template can see needs a Change Intent under `.intentional/intents/`, made with `intentional add`. This repository has two release units: `service`, the Workers in `src/`, and `release-chain`, the template in `templates/release-chain/`. List each unit the change affects, with its bump: `major` breaks compatibility, `minor` adds a capability and `patch` fixes a defect, and before 1.0.0 `major` gives `0.(x+1).0` while `minor` and `patch` give `0.x.(y+1)`. Write the changelog text about what the user sees.

```sh
intentional add --release-unit release-chain:patch --message "Retry the Homebrew tap push when another product commits first."
```

A change to tests, design documents or tooling that no user can see needs no intent. No check enforces this, because whether users can see a change is a judgement. The author adds an intent for each change users can see, and the reviewer checks that every such change has one.

A change users can see, such as a new template question, a changed workflow or a new behaviour of the service, also needs a pull request to the user documentation in [wyrd-company/intentional.foo](https://github.com/wyrd-company/intentional.foo), under `docs/user/`. Product-level documents, such as the Intentional Release concept, the jobs, the personas and the terms shared with the CLI, live in [wyrd-company/intentional](https://github.com/wyrd-company/intentional); change them there.

## Checking a change

Run `task check` and `intentional check` before pushing. Together they run the same checks as pull request CI; use the Intentional version pinned under `data.intentional.version` in the [template data](templates/release-chain/template.yml).

| Command | Result |
| --- | --- |
| `task build` | Bundles all four Workers into `dist/` using Wrangler's dry run. |
| `task typecheck` | Generates the Cloudflare runtime types and checks the TypeScript. |
| `task lint` | Checks source, Markdown and YAML. |
| `task test` | Runs the Workers locally and exercises queue delivery and both Durable Object bindings, validates the [message specification](docs/specifications/release-messages.yml)'s examples and invalid messages against its schema, drives the release saga with messages against fakes of GitHub, the publish targets and the release index, and drives several releases of one repository through their sagas and the release index's rules. Renders the [release chain template](templates/release-chain/template.yml) with Toha, validates the plan data it writes and checks its workflows with actionlint. Runs the template's actions against a fake Intentional Release and GitHub API, its cut against Git repositories with Intentional, and its npm and crates.io publishers with npm and the pinned Cargo against a fixture registry in `tests/fixtures/release-chain/registry.mjs`. |
| `task dev` | Starts the local Wrangler runtime with the ingress Worker as the HTTP entry point. |

The release saga's rules live in `src/saga/`, apart from the Workers, and reach GitHub, publish targets and the release index only through the ports in `src/saga/ports.ts`. `tests/support/saga-world.ts` drives a saga with a fake clock and a fake of each port. `src/state/ports.ts` builds the saga's ports for the state Worker, wiring the release index Durable Object, GitHub and the publish targets. The release index's rules live in `src/release-index/`, apart from its Durable Object in `src/state/release-index.ts`, and `tests/support/repository-world.ts` drives several releases of one repository with them.

## Versions and changelogs

Intentional versions this repository's two release units. The service's version is in the root `package.json` and its changelog is the root [CHANGELOG.md](CHANGELOG.md); the template's version is the `version` field in [templates/release-chain/template.yml](templates/release-chain/template.yml) and its changelog is [templates/CHANGELOG.md](templates/CHANGELOG.md). Tags are `service@<version>` and `release-chain@<version>`. Adopters pin the template by commit in their `.toha.json`, where Toha also records the template's declared version as `template_version`.

Nothing here runs the release chain yet, so a release is made by hand with the binary pinned under `data.intentional.version` in the [template data](templates/release-chain/template.yml). Tags are never made on a branch: a squash merge would leave them behind.

1. For each release, fetch the tags and run `intentional status`, then `intentional plan > release-plan.json` and `intentional apply`. Land the version commit through a pull request.
2. On the commit that lands, run `intentional tag --plan release-plan.json`. It creates annotated tags in your clone only; push the ones it names, for example `git push origin service@0.2.0`.

Merging a version commit deploys the service as every merge to `main` does; the version is a label on that deployment, not a gate on it. The Check workflow runs `intentional check` on every pull request, which fails when the versions, changelogs, release model and tags disagree; run it locally to see the same report. It does not check that a release was tagged: a version commit passes before its tag exists, so push the tags step 2 names once the commit lands. The tag streams start at `service@0.1.0` and `release-chain@0.1.0`.

## Deploying the service

The [Deploy workflow](.github/workflows/deploy.yml) deploys the service to [release.intentional.foo](https://release.intentional.foo) when a change lands on `main`. It deploys the Worker that owns the Durable Objects first, then the queue consumer, then the ingress and webhook Workers. In the repository's GitHub settings, the `release-deploy` environment allows the `main` branch and holds the `CLOUDFLARE_API_TOKEN` environment secret.

The state Worker uses `GITHUB_APP_ACTOR_ID` to correlate re-runs with the GitHub App that requested them. Configure the App bot's numeric GitHub user ID alongside `GITHUB_APP_ID` when deploying with a different App.
