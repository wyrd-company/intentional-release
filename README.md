# Intentional Release

Intentional release apparatus. The service follows a release from its version tag through the workflows that build, test and publish it. See the [release orchestration design](docs/technical-designs/release-orchestration.yml).

For local setup and service checks, see [Contributing](CONTRIBUTING.md).

## Running the service

After [setting up the project](CONTRIBUTING.md#setting-up), run `task dev` to start all four Workers locally. Run `task build` to bundle them without deploying.

The [Deploy workflow](.github/workflows/deploy.yml) deploys the service to [release.intentional.foo](https://release.intentional.foo) when a change lands on `epic/tracked-intentional`. It deploys the Worker that owns the Durable Objects first, then the queue consumer, then the ingress and webhook Workers.

In the repository's GitHub settings, the `release-deploy` environment allows the `epic/tracked-intentional` branch and holds the `CLOUDFLARE_API_TOKEN` environment secret. At go-live, change the workflow's push trigger and the environment's allowed branch to `main`.

## Adopting the release chain template

The [release chain template](templates/release-chain/template.yml) is a [Toha](https://wyrd.foo/docs/toha/) template. It interviews you about a repository that versions its releases with [Intentional](https://github.com/wyrd-company/intentional). From your answers it writes the plan Intentional Release follows for each release into `.github/intentional/plan.json`, and the workflows that cut, build and stage each release. The [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) describes the chain they belong to.

Before you start, install Toha 0.5.1 or later, and make sure the repository has the release model Intentional writes, `.intentional/release-model.json`. The interview reads the release units from it.

From the repository's root, run the interview in a terminal:

```sh
toha apply gh:wyrd-company/intentional-release#templates/release-chain .
```

The interview asks:

- where people get what the repository releases: GitHub Release binaries, crates.io, npm or a Homebrew tap, and for each target its release unit, its packages or its tap, and whether it downloads files from the GitHub Release, so it is published after the GitHub Release is public;
- for the GitHub Release, each build of its files with the runner it runs on, and the action that builds them; for Homebrew, the action that writes the formula;
- whether to smoke test the npm packages through a stand-in registry;
- whether each release is announced;
- which workflow builds and tests each push to the default branch, and which command, if any, brings files such as a lockfile up to date with a release's versions;
- whether the default branch requires pull requests, and if so whether the release pull request waits until it is up to date;
- what a bad release could reach, which suggests a level on the accountability ladder, and the level to use.

This version of the template offers the Tracked level only, and asks for no deployment environments. Toha records your answers in `.toha.json`.

Once it has written the files, the template lists the setup your answers call for. Commit what it wrote and `.toha.json`, then do the setup once: install the Intentional GitHub App on the repository, which registers it with Intentional Release, add the build and formula actions your answers name, add the trusted publisher or credential each publish target needs, and, on the release pull request route, change the repository settings that route needs.

### What the template writes

| File | What it does |
| --- | --- |
| `.github/intentional/plan.json` | The plan data: each publish target, the gates and the workflow of each step. |
| `.github/workflows/version.yml` | Runs when your CI workflow succeeds for a push to the default branch. It applies the pending intents and runs your after-apply command. Then it commits the version to the default branch, or to `release/next` for the release pull request. Once the version commit has landed, it tags it with `intentional tag --plan` and reports Release Started with the release plan. |
| `.github/workflows/release.yml` | The first step of each release, which Intentional Release dispatches at the release's tag. It checks the release with `intentional verify`. It runs your build action once for each GitHub Release build, and writes `SHA256SUMS`. It packages the crates with the pinned Cargo, packs the npm packages and runs your formula action. Then it stages everything on the release's draft GitHub Release and reports the staged files with their SHA-256 digests. |
| `.github/workflows/abandon.yml` | Run by hand with a release's version tag to abandon that release. |
| `.github/workflows/release-contents.yml` | The check `Release contents`, on the release pull request's stricter path. It fails when merging the release pull request would leave a pending intent. |
| `.github/actions/intentional-release/` | The actions the workflows share. They report each workflow's event to Intentional Release and verify each dispatch with it, signed in with the run's OIDC token. They also install the pinned Intentional, cut a release, describe a release from its tags and stage its files. |

At the Tracked level, each job that does a step's work first asks Intentional Release whether this run may do it. A run that Intentional Release tells to stop does nothing and reports nothing. So when you run a step by hand, the same gates hold it as hold a dispatched step.

A release names only the publish targets whose release unit it carries. A release that carries only a unit no target publishes, such as a documentation unit, has no publish target.

The build action is a composite action that release.yml runs in a checkout of the tagged commit. Name it as `./` or `./` and a folder of this repository, or as `owner/repository@ref` or `owner/repository/folder@ref` for one in another repository, where `ref` is any tag, branch or commit Git accepts as a ref name. Every character must also be one YAML carries as it is in a quoted value: no control characters, U+FFFE, U+FFFF, U+0085, U+2028 or U+2029. The formula action is named the same way. [`scripts/action-reference-pattern.mjs`](scripts/action-reference-pattern.mjs) builds the pattern the template checks these names with. It takes the inputs `target`, the build's name, and `output-directory`, the folder to write that build's files to. The formula action takes the inputs `release`, `version`, `files-directory`, the folder that holds the GitHub Release's files, and `output`, the file to write the formula to. [`tests/fixtures/release-chain/intentional-actions`](tests/fixtures/release-chain/intentional-actions) holds Intentional's own build and formula actions.

To take a newer version of the template, run the same command with `--update`, which replays your recorded answers. Add `--reanswer` to change them.
