# Intentional Release

Intentional Release builds, tests and publishes a version in GitHub Actions, with optional human approval before publishing. Publish to a GitHub Release, a Homebrew tap, the floating major tag of a GitHub Action, crates.io, npm, Linux package repositories (APT, RPM and the AUR), or GitHub Container Registry (GHCR) as a container image or a Dev Container Feature.

It is the release half of [Intentional](https://github.com/wyrd-company/intentional). With the [Intentional CLI](https://github.com/wyrd-company/intentional-cli), each change carries a change intent with the release units it affects, its significance and its changelog text. The version workflow turns the pending intents into a version, a changelog and a tag, then starts the release run at that tag.

## Features

- The release chain stages the build's files with their SHA-256 digests and smoke tests them before publishing. For a public repository, it adds GitHub build attestations to the staged files.
- When a release publishes to npm or crates.io, the run waits until each of those registries serves the staged bytes before its dependent hooks and the announcement can run.
- Every completed release ends as a published GitHub Release with its notes. For a release without the GitHub Release target, the **Keep build-staged files on the published GitHub Release?** interview option keeps staged publish files attached.
- Your own workflows, such as one that publishes your documentation, run as release hooks inside the publishing run. The announcement, when enabled, follows publication and hooks.
- For approval, use GitHub environment reviewers on a public repository or a private repository on GitHub Enterprise Cloud. Private repositories on GitHub Free, Pro or Team can use the Intentional Release approval service. Either path waits after smoke tests without holding a runner. [Release approval](https://intentional.foo/docs/release/release-chain/#release-approval)
- One release runs at a time. Use **Re-run failed jobs** in GitHub Actions to retry from the failure. [Recover a release](https://intentional.foo/docs/release/recover-standalone/)
- If you enable rehearsal, the chain builds and smoke tests each GitHub Release build on pull requests, on pushes to the default branch and every week. [Rehearsal](https://intentional.foo/docs/release/release-chain/#rehearsal)

## Adopting the release chain template

The [release chain template](templates/release-chain/template.yml) is a [Toha](https://wyrd.foo/docs/toha/) template. It interviews you about a repository that versions its releases with the Intentional CLI, then writes the release plan and the workflows that cut, build, test and publish each release.

You need Toha 0.6.0 or later, and the release model the Intentional CLI writes, `.intentional/release-model.json`. If that file is not in the repository, run `intentional model` and commit it and `.gitattributes` first, because the interview cannot continue without it. From the repository's root, run the interview in a terminal:

```sh
toha apply gh:wyrd-company/intentional-release#templates/release-chain .
```

The interview asks the questions that apply to your repository.

- “Where do people get what this repository releases?” For each target you choose, name what it publishes, or choose none when the repository only tags releases, deploys through release hooks, or announces. For a GitHub Release, name each build and its runner, the actions that build and test its files, and any archive to extract before the smoke test. For crates.io or npm, name each crate or package. For npm, optionally choose a build action (`npm_build_recipe`) and a Node.js version (`npm_node_version`). For Homebrew, name the tap, the formula's path and the action that writes it. Say whether the tap takes changes only through pull requests (`homebrew_pull_request`) and whether the formula installs an npm package of the same release (`homebrew_from_npm`). For the Action at the repository root, say whether it installs its files from the GitHub Release. For GHCR, name the `owner/name` container image, the actions that build/push the candidate image and smoke test it by digest, and whether stable releases also move floating tags. For a Dev Container Feature, name its namespace on GHCR as `owner/name`, its ID, the actions that build/push the candidate Feature and smoke test it by digest, and whether stable releases also move floating tags and the collection metadata. For both GHCR targets, say whether they install the npm packages of the same release (`ghcr_from_npm`, `devcontainer_feature_from_npm`). For Linux packages, choose GitHub Release too, and give the package names, test commands, architectures, repository information, and the action and secrets used for submission.
- “Announce each release once every target serves it?” If you do, name the action that announces the release.
- “Name a workflow of this repository's own to run in each release as a release hook (empty to finish).” Name the release unit the hook runs for and any publish targets it waits for.
- “Which workflow builds and tests each push to the default branch?”
- “Which command brings files that follow the versions, such as a lockfile, up to date? (empty for none)” After `intentional apply` writes a release's new versions, files that record them, such as `Cargo.lock`, can be out of date. `version.yml` runs this command next and commits what it changes with the version commit. For a Rust workspace with a `Cargo.lock`, answer `cargo update --workspace`.
- “Does the default branch require a pull request for every change?” If it does, “Should the release pull request wait until it is up to date before it merges?”
- “Require human approval before publishing each release?” (`approval`, default No).
- “How should production approval be enforced?” (`approval_path`). If you enable approval, choose `github-environment` (the default) or `service`. The GitHub environment path adds an approval job to `release.yml`. The service path ends `release.yml` after requesting approval and adds `promote.yml` to publish the staged build after approval.
- “Which GitHub environment holds production approval?” (`approval_environment`, default `production`). This question applies to the GitHub environment path.

Commit what it writes and `.toha.json`, then do the setup it lists. Retire your previous release and publication workflows, and turn any that still need to run with each release into release hooks. The [adoption guide](https://intentional.foo/docs/release/adopt/) walks through the interview and setup.

For GitHub environment approval, create the environment with required reviewers, disable administrator bypass and allow deployment from version tags. For service approval, install the Intentional Release GitHub App and set npm and crates.io trusted publishers to use `promote.yml`. Use `release.yml` for trusted publishing with GitHub environment approval or with approval off.

By default, the release chain runs `npm pack` on the package folders from the release model. Set `npm_build_recipe` to a composite action if the packages need to be assembled before packing. The chain calls the action for each npm release unit in the release with `version` and `output-directory`. If selected packages belong to more than one unit, the action also receives `release-unit`. It writes one tarball for each selected package of the unit directly into that directory, using npm's filename convention, such as `scope-package-1.2.3.tgz` for `@scope/package` at `1.2.3`. The chain verifies the set of tarballs, then stages, smoke tests and publishes those bytes. Set `npm_node_version` to use the same Node.js selector in the npm build, smoke test and publisher. Leave it empty to use the template's Node.js version. Choose a Node.js version compatible with the npm CLI pinned for trusted publishing.

If the npm packages carry programs built for the GitHub Release, answer yes to `npm_from_builds`. For the GitHub Release's unit the recipe receives the collected assets and `SHA256SUMS` in `files-directory`. List all platform packages in the launcher's `optionalDependencies` at the exact version being released. Each platform package names one `os` and one `cpu` and includes the corresponding program from the GitHub Release.

Every npm smoke test installs the staged packages through local Verdaccio using npm and pnpm. The run reports platform packages that no smoke runner installed through the launcher. Publishing waits until npm serves all the platform tarballs with the staged bytes before uploading the launcher.

For a brand-new npm package, complete the one-time first publish before adding a Trusted Publisher. [First-publish bootstrap for npm](https://intentional.foo/docs/release/adopt/#first-publish-bootstrap-for-npm).

A Dev Container Feature publishes to two packages: the Feature at `ghcr.io/<namespace>/<feature-id>`, and the collection metadata, which tools read to list your Features, at `ghcr.io/<namespace>:latest`. Give the namespace a name of its own, such as `wyrd-company/app-features` beside the image `wyrd-company/app`. The interview refuses a namespace that is also your container image, because the metadata would replace the image's `latest`. Your build action receives `feature`, `collection`, `tag`, `version`, `digest-file` and `collection-digest-file`. It pushes both artifacts under the candidate `tag` and writes their digests to the two files. Push `{}` as each manifest's config, as the Dev Container CLI does. The chain refuses an empty config, because it cannot be tagged at publish.

If the container image or the Feature installs the npm packages of the same release, npm does not have them yet when it is built. Answer yes to `ghcr_from_npm` or `devcontainer_feature_from_npm`, and the chain packs the npm packages first. The build action then receives `npm-directory`, a folder with the exact tarballs npm will publish and `intentional-release-npm.json`:

```json
{
  "packages": [
    {
      "name": "@scope/package",
      "version": "1.2.3",
      "file": "scope-package-1.2.3.tgz",
      "sha256": "<64 hexadecimal characters>",
      "integrity": "sha512-<base64>"
    }
  ]
}
```

Install any packages staged for this release from that folder and pin them by those digests. Use npm for packages of units the release leaves out. The Feature's smoke action receives the same folder, so it can serve the tarballs from a local registry. The chain publishes the image or Feature once npm serves the packages. `npm-directory` is empty in a release that does not carry the npm packages.

If you use Renovate, extend the preset the template writes to `.github/intentional/renovate.json`, as the [adoption guide](https://intentional.foo/docs/release/adopt/#renovate) describes. It keeps Renovate off what the template updates.

The [release chain guide](https://intentional.foo/docs/release/release-chain/) describes each file the template writes and how the chain runs.

The [release hooks guide](https://intentional.foo/docs/release/hooks/) shows how to run a workflow of your own, such as one that publishes your documentation, in each release.

To take a newer version of the template, or to change your answers, see [Update the template](https://intentional.foo/docs/release/adopt/#update-the-template).

## Approval and template-update service

A single Cloudflare Worker at `release.intentional.foo` handles approval requests from Actions, webhooks from GitHub, and service-driven template-update interviews. For approvals, it records decisions in the **Intentional Release** check run and asks GitHub Actions to start `promote.yml` or `abandon.yml`. For template updates, it receives `release-chain@<semver>` release webhooks, fans out `update-template.yml` dispatches after a 24-hour cooldown, and hosts the browser Interview UI at `/updates/<session_id>`.

The [Worker configuration](src/wrangler.json) binds three SQLite-backed Durable Objects. `RepositoryRegistrations` records which repositories have installed the App, their template-update subscriptions, release fan-outs, and expiring session reverse-lookups. `RepositoryApprovals` stores approval and dispatch state, and `RepositoryTemplateUpdates` stores multi-round interview sessions and per-repository fan-out dispatches, both driven by Durable Object alarms. The Worker needs no Cloudflare Queue.

Both `staging` and `production` environments bind `TEMPLATE_SOURCE_REPOSITORY_ID` (`1469812157`) and the Secrets Store secrets `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_CLIENT_SECRET`, `SESSION_SIGNING_KEY`, and `TEMPLATE_RELEASE_WEBHOOK_SECRET`. `production` sets `GITHUB_APP_ID` (`6078318`) and `GITHUB_APP_CLIENT_ID` (`Iv23liiOpsq1rleeVbsY`) directly in `src/wrangler.json`; `staging` receives its staging App's `GITHUB_APP_ID` and `GITHUB_APP_CLIENT_ID` as Cloudflare Worker variables preserved by `keep_vars: true`. Each deployment also sets `ALLOWED_GITHUB_ACCOUNT_IDS` to a comma-separated list of numeric GitHub account IDs (an empty, missing or malformed list permits no accounts). The Intentional Release GitHub App uses repository permissions **Actions: write**, **Checks: write** and **Metadata: read**.

In each GitHub App's **General → Identifying and authorizing users** settings, register the environment's exact OAuth callback URL (`https://staging.release.intentional.foo/auth/github/callback` on the staging App, `https://release.intentional.foo/auth/github/callback` on the production App) with no user OAuth scopes required. After deploying either environment, verify OAuth wiring without exposing secrets by checking that `curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' 'https://<host>/auth/github/login?return_to=%2Fupdates%2Fsubscriptions%2F1'` returns `302` redirecting to `https://github.com/login/oauth/authorize` with `client_id=<GITHUB_APP_CLIENT_ID>` and `redirect_uri=https%3A%2F%2F<host>%2Fauth%2Fgithub%2Fcallback`.

## Local development

After installing the prerequisites in [CONTRIBUTING.md](CONTRIBUTING.md#setting-up), run:

```sh
task setup
task dev
```

`task dev` starts the Worker locally with Wrangler and `src/wrangler.json`. Run `task test` for the approval service and template tests. The local Worker tests exercise both Durable Objects against a simulated GitHub API. Run `task check` and `intentional check` before opening a pull request.

## Credits

- [Cloudflare Workers](https://developers.cloudflare.com/workers/) and Durable Objects run the approval service.
- [Toha](https://wyrd.foo/docs/toha/) renders the release chain template.
