# Intentional Release

Intentional release apparatus.

Intentional Release takes a version from its tag to everywhere your users get it: your workflows build it once, and the service starts each next step for you and waits until each package is available.

It is the release half of [Intentional](https://github.com/wyrd-company/intentional). With the [Intentional CLI](https://github.com/wyrd-company/intentional-cli), each change carries a change intent: the release units it affects, its significance and its changelog text. The release chain's version workflow runs the CLI to turn the pending intents into a version, a changelog and a tag, and from that tag Intentional Release runs your release workflows until every publish target serves the release.

## Features

- Adopt it from an interview: the release chain template writes the release plan and the small workflows that cut, build and stage each release, and lists the setup your answers call for.
- Each release is followed from its version tag to its end, and each next step starts when the steps before it have finished.
- Each release is built once: its files are staged on a draft GitHub Release with their SHA-256 digests, and the GitHub Release, npm and Homebrew publish those same files. crates.io is the exception, because `cargo publish` packages the crate again: once crates.io serves it, the service compares its checksum with the staged digest. On a mismatch the steps that wait on crates.io and the announcement are held, but the different crate is already public, so a person yanks it and abandons the release.
- The service waits until each publish target, such as crates.io, npm or the GitHub Release, serves the release before it starts the steps that follow it.
- A check on the tagged commit shows each step's state, and its Retry button runs a failed step again without starting the release over.
- Your own workflows, such as one that publishes your documentation, run as release hooks inside each release.
- A rehearsal builds and smoke tests every build on its own runner on pull requests, on each push to the default branch and every week, so a change to your repository or to a runner image that breaks a build fails before a release depends on it. The chain extracts each build's archive itself, with the tools the runner's operating system provides. See [Rehearsal](https://intentional.foo/docs/release/release-chain/#rehearsal) and [Archives](https://intentional.foo/docs/release/release-chain/#archives).
- At the Tracked level, each job that does a step's work first checks with the service that it is the run the service started, so a run started by hand or re-run directly in GitHub stops before doing any work and points to Retry on the release check.

## Adopting the release chain template

The [release chain template](templates/release-chain/template.yml) is a [Toha](https://wyrd.foo/docs/toha/) template. It interviews you about a repository that versions its releases with the Intentional CLI, then writes the plan Intentional Release follows for each release and the workflows that cut, build and stage each release.

You need Toha 0.5.1 or later, and the release model the Intentional CLI writes, `.intentional/release-model.json`. If that file is not in the repository, run `intentional model` and commit it and `.gitattributes` first, because the interview cannot continue without it. From the repository's root, run the interview in a terminal:

```sh
toha apply gh:wyrd-company/intentional-release#templates/release-chain .
```

Commit what it writes and `.toha.json`, then do the setup it lists once, starting with installing the Intentional Release GitHub App on the repository. Retire your previous release and publication workflows, so they cannot publish alongside the chain, and make any that must still run with each release into release hooks. The [adoption guide](https://intentional.foo/docs/release/adopt/) walks through the interview and the setup.

If you use Renovate, add this object to the `packageRules` array in your Renovate configuration (create the array if needed). The template owns the Node version in these generated workflows; update it by applying a newer template instead of accepting a change to the rendered files.

```json
{
  "description": "The release-chain template owns the Node.js version in these generated workflows.",
  "matchManagers": ["github-actions"],
  "matchDepTypes": ["uses-with"],
  "matchPackageNames": ["actions/node-versions"],
  "matchFileNames": [
    ".github/workflows/publish-npm.yml",
    ".github/workflows/release.yml",
    ".github/workflows/smoke.yml"
  ],
  "enabled": false
}
```

The [release chain guide](https://intentional.foo/docs/release/release-chain/) describes each file the template writes and how the chain runs.

The [release hooks guide](https://intentional.foo/docs/release/hooks/) shows how to run a workflow of your own, such as one that publishes your documentation, in each release.

To take a newer version of the template, or to change your answers, see [Update the template](https://intentional.foo/docs/release/adopt/#update-the-template).

## Credits

- [Cloudflare Workers](https://developers.cloudflare.com/workers/), with Queues and Durable Objects, run the service.
- [Toha](https://wyrd.foo/docs/toha/) renders the release chain template.
