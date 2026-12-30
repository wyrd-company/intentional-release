# Contributing to Intentional Release

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/intentional-release/issues) to report a bug or propose a change. For a bug, include the steps to reproduce it and what you expected to happen.

## Setting up

Use the Node.js version in [.node-version](.node-version), Python 3.11 or later, [Task](https://taskfile.dev/installation/) 3.55.0, [uv](https://docs.astral.sh/uv/getting-started/installation/), and the tools the release chain template's tests run: [Toha](https://wyrd.foo/docs/toha/install/) 0.6.0, [actionlint](https://github.com/rhysd/actionlint) 1.7.12, [ShellCheck](https://github.com/koalaman/shellcheck) 0.11.0, [yq](https://github.com/mikefarah/yq) 4.54.3, jq, Git, and [rustup](https://rustup.rs/) with the Cargo pinned under `data.cargo_version` in the [template data](templates/release-chain/template.yml), with which the registry publisher tests package and publish crates to a fixture registry. The tests of the Windows signature check also run when [PowerShell](https://learn.microsoft.com/powershell/scripting/install/installing-powershell) (`pwsh`) is installed, and are skipped without it. Install Corepack separately because Node.js 26 no longer bundles it. Corepack reads the pnpm version from [package.json](package.json). Task uses uv to run the pinned Markdown and YAML tools.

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
| `task build` | Bundles the staging and production Workers into `dist/` using Wrangler's dry run. |
| `task typecheck` | Generates the Cloudflare runtime types and checks the TypeScript. |
| `task lint` | Checks source, Markdown and YAML. |
| `task test` | Exercises the approval service and both Durable Objects against a simulated GitHub API and validates the [approval schema](docs/specifications/release-approval.schema.v2.json). Renders the [release chain template](templates/release-chain/template.yml) with Toha, validates the plan data it writes and checks its workflows with actionlint. Runs the template's actions against a fake Intentional Release and GitHub API, its cut against Git repositories with Intentional, and its npm and crates.io publishers with npm and the pinned Cargo against a fixture registry in `tests/fixtures/release-chain/registry.mjs`. |
| `task dev` | Runs the approval service locally with the staging configuration. |

## Versions and changelogs

Intentional versions this repository's two release units. The service's version is in the root `package.json` and its changelog is the root [CHANGELOG.md](CHANGELOG.md); the template's version is the `version` field in [templates/release-chain/template.yml](templates/release-chain/template.yml) and its changelog is [templates/CHANGELOG.md](templates/CHANGELOG.md). Tags are `service@<version>` and `release-chain@<version>`. Adopters pin the template by commit in their `.toha.json`, where Toha also records the template's declared version as `template_version`.

When [Check](.github/workflows/check.yml) passes on a push to `main`, [Version](.github/workflows/version.yml) commits and tags the pending changes and starts [Release](.github/workflows/release.yml) at the first release tag. The [release plan](.github/intentional/plan.json) selects the `service` unit for deployment. A release of `release-chain` alone skips the Worker.

## Deploying the service

The [build workflow](.github/workflows/build.yml) bundles the [Worker](src/wrangler.json) for staging and production without deployment credentials. The [deployment workflow](.github/workflows/deploy-cloudflare-worker.yml) deploys staging and [checks](.github/actions/verify-worker/action.yml) that its public `GET /health` response reports the expected release tag and Worker version. After staging passes and a reviewer approves production in GitHub, the workflow deploys to [release.intentional.foo](https://release.intentional.foo) and repeats the check.
