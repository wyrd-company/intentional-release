# Contributing to Intentional Release

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/intentional-release/issues) to report a bug or propose a change. For a bug, include the steps to reproduce it and what you expected to happen.

## Setting up

Use the Node.js version in [.node-version](.node-version), Python 3.11 or later, [Task](https://taskfile.dev/installation/) 3.55.0, [uv](https://docs.astral.sh/uv/getting-started/installation/), and the tools the release chain template's tests run: [Toha](https://wyrd.foo/docs/toha/install/) 0.5.1, [actionlint](https://github.com/rhysd/actionlint) 1.7.12, [ShellCheck](https://github.com/koalaman/shellcheck) 0.11.0, [yq](https://github.com/mikefarah/yq) 4.54.3, jq and Git. Corepack reads the pnpm version from [package.json](package.json). Task uses uv to run the pinned Markdown and YAML tools.

Install the Intentional version pinned under `data.intentional.version` in the [template data](templates/release-chain/template.yml). Download it from the GitHub Releases of `data.intentional.bootstrap_repository` when that field is present, or `data.intentional.repository` otherwise. Check the archive against the corresponding `data.intentional.sha256` digest and put the binary on `PATH`.

```sh
corepack enable
task setup
```

Install [Lefthook](https://lefthook.dev/installation/) and run `task hooks:install` to enable formatting and lint checks before commits and validate commit subjects.

## Making a change

Create a branch from the branch your pull request will target and use [Conventional Commits](https://www.conventionalcommits.org/). In the pull request, describe the change, link the issue it serves and include the checks you ran.

A change users can see, such as a new template question, a changed workflow or a new behaviour of the service, also needs a pull request to the user documentation in [wyrd-company/intentional.foo](https://github.com/wyrd-company/intentional.foo), under `docs/user/`. Product-level documents, such as the Intentional Release concept, the jobs, the personas and the terms shared with the CLI, live in [wyrd-company/intentional](https://github.com/wyrd-company/intentional); change them there.

## Checking a change

Run `task check` before pushing. It runs the same project checks as pull request CI.

| Command | Result |
| --- | --- |
| `task build` | Bundles all four Workers into `dist/` using Wrangler's dry run. |
| `task typecheck` | Generates the Cloudflare runtime types and checks the TypeScript. |
| `task lint` | Checks source, Markdown and YAML. |
| `task test` | Runs the Workers locally and exercises queue delivery and both Durable Object bindings, validates the [message specification](docs/specifications/release-messages.yml)'s examples and invalid messages against its schema, drives the release saga with messages against fakes of GitHub, the publish targets and the release index, and drives several releases of one repository through their sagas and the release index's rules. Renders the [release chain template](templates/release-chain/template.yml) with Toha, validates the plan data it writes and checks its workflows with actionlint. Runs the template's actions against a fake Intentional Release and GitHub API, and its cut against Git repositories with Intentional. |
| `task dev` | Starts the local Wrangler runtime with the ingress Worker as the HTTP entry point. |

The release saga's rules live in `src/saga/`, apart from the Workers, and reach GitHub, publish targets and the release index only through the ports in `src/saga/ports.ts`. `tests/support/saga-world.ts` drives a saga with a fake clock and a fake of each port. `src/state/ports.ts` builds the saga's ports for the state Worker, wiring the release index Durable Object, GitHub and the publish targets. The release index's rules live in `src/release-index/`, apart from its Durable Object in `src/state/release-index.ts`, and `tests/support/repository-world.ts` drives several releases of one repository with them.

## Deploying the service

The [Deploy workflow](.github/workflows/deploy.yml) deploys the service to [release.intentional.foo](https://release.intentional.foo) when a change lands on `main`. It deploys the Worker that owns the Durable Objects first, then the queue consumer, then the ingress and webhook Workers. In the repository's GitHub settings, the `release-deploy` environment allows the `main` branch and holds the `CLOUDFLARE_API_TOKEN` environment secret.

The state Worker uses `GITHUB_APP_ACTOR_ID` to correlate re-runs with the GitHub App that requested them. Configure the App bot's numeric GitHub user ID alongside `GITHUB_APP_ID` when deploying with a different App.
