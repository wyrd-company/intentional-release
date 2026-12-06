# Intentional Release

Intentional release apparatus. The service follows a release from its version tag through the workflows that build, test and publish it. See the [release orchestration design](docs/technical-designs/release-orchestration.yml).

For local setup and service checks, see [Contributing](CONTRIBUTING.md).

## Running the service

After [setting up the project](CONTRIBUTING.md#setting-up), run `task dev` to start all four Workers locally. Run `task build` to bundle them without deploying.

The [Deploy workflow](.github/workflows/deploy.yml) deploys the service to [release.intentional.foo](https://release.intentional.foo) when a change lands on `epic/tracked-intentional`. It deploys the Worker that owns the Durable Objects first, then the queue consumer, then the ingress and webhook Workers.

In the repository's GitHub settings, the `release-deploy` environment allows the `epic/tracked-intentional` branch and holds the `CLOUDFLARE_API_TOKEN` environment secret. At go-live, change the workflow's push trigger and the environment's allowed branch to `main`.

## Adopting the release chain template

The [release chain template](templates/release-chain/template.yml) is a [Toha](https://wyrd.foo/docs/toha/) template. It interviews you about a repository that versions its releases with [Intentional](https://github.com/wyrd-company/intentional), and writes the plan Intentional Release follows for each release into `.github/intentional/plan.json`. The [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) describes the chain it belongs to.

Before you start, install Toha 0.5.1 or later, and make sure the repository has the release model Intentional writes, `.intentional/release-model.json`. The interview reads the release units from it.

From the repository's root, run the interview in a terminal:

```sh
toha apply gh:wyrd-company/intentional-release#templates/release-chain .
```

The interview asks:

- where people get what the repository releases: GitHub Release binaries, crates.io, npm or a Homebrew tap, and for each target its release unit, its packages or its tap, and whether it downloads files from the GitHub Release, so it is published after the GitHub Release is public;
- whether to smoke test the npm packages through a stand-in registry;
- whether each release is announced;
- whether the default branch requires pull requests, and if so whether the release pull request waits until it is up to date;
- what a bad release could reach, which suggests a level on the accountability ladder, and the level to use.

This version of the template offers the Tracked level only, and asks for no deployment environments. Toha records your answers in `.toha.json`.

Once it has written the files, the template lists the setup your answers call for. Commit `.github/intentional/plan.json` and `.toha.json`, then do the setup once: install the Intentional GitHub App on the repository, which registers it with Intentional Release, add the trusted publisher or credential each publish target needs, and, on the release pull request route, change the repository settings that route needs.

To take a newer version of the template, run the same command with `--update`, which replays your recorded answers. Add `--reanswer` to change them.
