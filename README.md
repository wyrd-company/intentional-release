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
- A step you run by hand is held by the same gates as one the service starts.

## Adopting the release chain template

The [release chain template](templates/release-chain/template.yml) is a [Toha](https://wyrd.foo/docs/toha/) template. It interviews you about a repository that versions its releases with the [Intentional CLI](https://github.com/wyrd-company/intentional-cli). From your answers it writes the plan Intentional Release follows for each release into `.github/intentional/plan.json`, and the workflows that cut, build and stage each release. The [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) describes the chain they belong to.

Before you start, install Toha 0.5.1 or later, and make sure the repository has the release model Intentional writes, `.intentional/release-model.json`. The interview reads the release units from it.

From the repository's root, run the interview in a terminal:

```sh
toha apply gh:wyrd-company/intentional-release#templates/release-chain .
```

The interview asks:

- where people get what the repository releases: GitHub Release binaries, crates.io, npm, a Homebrew tap or a floating major version tag for the GitHub Action at the repository root, and for each target its release unit, its packages or its tap, and whether it downloads files from the GitHub Release, so it is published after the GitHub Release is public;
- for the GitHub Release, each build of its files with the runner it runs on, and the action that builds them; for Homebrew, the action that writes the formula;
- for the root Action, the inputs to use in its smoke test, with inputs that select the installed version left at their defaults;
- whether to smoke test the npm packages through a stand-in registry;
- whether each release is announced;
- the repository's own workflows to run in each release as release hooks, one line each, as [Release hooks](#release-hooks) describes;
- which workflow builds and tests each push to the default branch, and which command, if any, brings files such as a lockfile up to date with a release's versions;
- whether the default branch requires pull requests, and if so whether the release pull request waits until it is up to date;
- what a bad release could reach, which suggests a level on the accountability ladder, and the level to use.

This version of the template offers the Tracked level only, and asks for no deployment environments. Toha records your answers in `.toha.json`.

Once it has written the files, the template lists the setup your answers call for. Commit what it wrote and `.toha.json`, then do the setup once: install the Intentional Release GitHub App on the repository, which registers it with Intentional Release, add the build and formula actions your answers name, add the trusted publisher or credential each publish target needs, and, on the release pull request route, change the repository settings that route needs.

Retire your previous release and publication workflows and any scripts they alone used, so they cannot publish alongside the chain. Migrate workflows that still need to run with each release as [release hooks](#release-hooks).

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

### What the template writes

| File | What it does |
| --- | --- |
| `.github/intentional/plan.json` | The plan data: each publish target, the gates and the workflow of each step. |
| `.github/workflows/version.yml` | Runs when your CI workflow succeeds for a push to the default branch. It applies the pending intents and runs your after-apply command. Then it commits the version to the default branch, or to `intentional-release/next` for the release pull request. Once the version commit has landed, it tags it with `intentional tag --plan` and reports Release Started with the release plan. |
| `.github/workflows/release.yml` | The first step of each release, which Intentional Release dispatches at the release's tag. It checks the release with `intentional verify`. It runs your build action once for each GitHub Release build, and writes `SHA256SUMS`. It packages the crates with the pinned Cargo, packs the npm packages and runs your formula action. Then it stages everything on the release's draft GitHub Release and reports the staged files with their SHA-256 digests. |
| `.github/workflows/abandon.yml` | Run by hand with a release's version tag to abandon that release. |
| `.github/workflows/release-contents.yml` | The check `Release contents`, on the release pull request's stricter path. It fails when merging the release pull request would leave a pending intent. |
| `.github/workflows/run-<hook>.yml` | One for each release hook. Intentional Release dispatches it at the version tag of the hook's release unit, and it calls your workflow from the tagged commit and reports the result. |
| `.github/actions/intentional-release/` | The actions the workflows share. They check each dispatch against the service's recorded run ID and attempt, and sign workflow reports with the run's OIDC token. They also install the pinned Intentional, cut a release, describe a release from its tags and stage its files. |

At the Tracked level, each working job checks its run ID and attempt with Intentional Release before doing work. A job whose attempt is refused fails before doing work and points to the release check. The service disregards any reports from that attempt.

A release names only the publish targets and release hooks for the units it carries. For example, an Intentional release carrying only `intentional-docs` records the tagged commit and an empty set of staged files, then runs any hook and announcement configured for that release. The Action's floating tag moves on stable releases of its unit, including major version zero.

On either route, allow GitHub Actions to create, force-push and delete branches matching `intentional-release/**/*` in branch protection rules and rulesets. Each tagging cut pushes a record under `intentional-release/cut/` atomically with its tags, so a rule blocking creation of the record branch also refuses the tags. The report job deletes the record after Intentional Release accepts the release event. Keep an unreported record while its run can still be rerun.

The release pull request uses `intentional-release/next`. Its candidate marker keeps the workflow files GitHub needs to authorize the tag push after the pull request merges. With the stricter check, the merge preview must have that same workflow tree and leave no intent pending. If the release has an Action floating tag, an anchor branch keeps the tagged commit's workflow files available until the publisher moves the floating tag.

The build action is a composite action that release.yml runs in a checkout of the tagged commit. Name it as `./` or `./` and a folder of this repository, or as `owner/repository@ref` or `owner/repository/folder@ref` for one in another repository, where `ref` is any tag, branch or commit Git accepts as a ref name. Every character must also be one YAML carries as it is in a quoted value: no control characters, U+FFFE, U+FFFF, U+0085, U+2028 or U+2029. The formula action is named the same way. [`scripts/action-reference-pattern.mjs`](scripts/action-reference-pattern.mjs) builds the pattern the template checks these names with. It takes the inputs `target`, the build's name, and `output-directory`, the folder to write that build's files to. The formula action takes `release`, the staging GitHub Release tag (for example `package@1.2.3`), `version`, the release unit's bare version (for example `1.2.3`), `files-directory`, the folder that holds the GitHub Release's files, and `output`, the file to write the formula to. Use `release` in archive download URLs and `version` for the formula version. [`tests/fixtures/release-chain/intentional-actions`](tests/fixtures/release-chain/intentional-actions) holds Intentional's own build and formula actions.

When a Homebrew formula downloads files from the GitHub Release, the interview looks for at least one macOS or x86-64 Linux smoke runner among the archive builds. The Linux labels it accepts are `ubuntu-latest`, `ubuntu-22.04`, `ubuntu-24.04`, `ubuntu-26.04`, `ubuntu-slim`, `linux-x64` and `linux-x86_64`, regardless of case. The Homebrew Linux test runs on `ubuntu-latest`. If your x86-64 build uses a custom label, keep its build runner and set its separate smoke runner to `ubuntu-latest`.

If an npm installer normally downloads files from a GitHub Release, have it read them from the directory in `INTENTIONAL_RELEASE_FILES` when the smoke workflow sets that variable. Resolve a relative path from the directory where npm was invoked; npm exposes that directory as `INIT_CWD` because it runs the installer in the package directory. Use the normal download path when it is unset.

### Release hooks

GitHub starts no workflow for a tag a workflow pushes with its `GITHUB_TOKEN`, or for a GitHub Release it publishes with it. Below the Proven level `version.yml` pushes the release's tags that way, and at every level the GitHub Release's publish workflow publishes it that way. So a workflow of your own that starts on a push of a version tag, or when a GitHub Release is published, such as one that publishes your documentation, does not start for the chain's releases. Make it a release hook instead: Intentional Release then runs it as a step of each release that carries its release unit, at that unit's version tag, once publishing may start and the publish targets it follows serve the release. Its step shows on the release check, a failure holds the release and the announcement, and Retry runs it again. The [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) describes hooks in `release-hooks` and the sections after it.

Name each hook in the interview on one line: its name, the workflow file under `.github/workflows/`, the release unit whose releases it runs in, then, optionally, `follows=` and the publish targets it waits for, and `permissions=` and the `GITHUB_TOKEN` permissions its workflow needs, `contents:read` when you name none, and `secrets=` and the repository and organization secrets its workflow reads, none when you name none. Name each target, each scope and each secret once; `id-token` takes `write` or `none`, and `models` `read` or `none`. The workflow can be any of yours but a workflow of the release chain or a `run-<hook>.yml` the template writes for a hook. For example, Intentional's docs workflow serves two release units, and passes two secrets on to the docs publisher it calls, so it is the workflow of two hooks:

```text
docs publish-docs.yml intentional-docs follows=github-release secrets=WYRD_TOOLS_DOCS_PUBLISHER_APP_ID,WYRD_TOOLS_DOCS_PUBLISHER_PRIVATE_KEY
product-page publish-docs.yml intentional follows=github-release secrets=WYRD_TOOLS_DOCS_PUBLISHER_APP_ID,WYRD_TOOLS_DOCS_PUBLISHER_PRIVATE_KEY
```

The template writes `run-<hook>.yml` for each hook, names each hook in the plan, and lists in its setup what to change in each hook's workflow. A hook waits for each target it follows that is in the release: in a release that carries only `intentional-docs`, there is no GitHub Release, and `docs` starts once publishing may start. A hook whose workflow needs a target that a release can leave out does its work without it in such a release.

Change each hook's workflow in five ways:

1. Add `workflow_call` to its `on:` key, with no required input.
2. Remove every trigger that starts it on a tag push, a tag's creation or a GitHub Release: a `push` without a filter, one with `tags` or `tags-ignore`, or one with no `branches` filter, `create`, and `release`. A `push` that also serves branches keeps them with a `branches` filter. Its other triggers, such as a `workflow_dispatch` for a run by hand, stay.
3. Make every check of the event accept the hook's run, whose `github.event_name` is `workflow_dispatch`. A check of `github.event_name == 'push'`, `github.event_name == 'release'` or `github.event.action == 'published'` would skip its job, and the hook's step would succeed with no work done. A check of `startsWith(github.ref, 'refs/tags/')` or of `github.ref_name` holds as it did.
4. Read the hook's context instead of the original event's payload: the tag from `github.ref_name` and the commit from `github.sha`, and the GitHub Release by its tag, with `gh release view "$GITHUB_REF_NAME"`, in place of `github.event.release`, `github.event.release.tag_name`, `github.event.ref` or `github.event.workflow_run.head_branch`. A hook that reads the GitHub Release follows `github-release`, so the release is public when it runs.
5. Declare under `workflow_call`'s `secrets:` key each repository or organization secret it reads, and name the same secrets in the hook's `secrets=`. `run-<hook>.yml` passes your workflow those secrets by name and no others, so a secret it reads that the hook does not name is empty. GitHub documents a call that passes a secret the workflow does not declare as an error, and actionlint reports one. A job that names an environment still reads that environment's secrets, and a reusable workflow your workflow calls in turn still receives only the secrets you pass it.

Intentional's `publish-docs.yml` changes like this:

```diff
 on:
-  workflow_run: # zizmor: ignore[dangerous-triggers]
-    workflows: [ Release ]
-    types: [ completed ]
-  push:
-    tags:
-      - "intentional-docs@*"
+  workflow_call:
+    secrets:
+      WYRD_TOOLS_DOCS_PUBLISHER_APP_ID:
+        required: true
+      WYRD_TOOLS_DOCS_PUBLISHER_PRIVATE_KEY:
+        required: true
   workflow_dispatch:
     inputs:
       ref:
@@
   publish:
     name: Publish to wyrd.foo
-    if: >-
-      github.event_name != 'workflow_run' ||
-      (github.event.workflow_run.conclusion == 'success' &&
-      github.event.workflow_run.event == 'push' &&
-      github.event.workflow_run.head_repository.full_name == github.repository)
     permissions:
       contents: read
     uses: wyrd-company/wyrd.foo/.github/workflows/publish-docs.yml@v2
     with:
-      ref: ${{ inputs.ref || github.event.workflow_run.head_branch || github.ref_name }}
+      ref: ${{ inputs.ref || github.ref_name }}
```

A workflow that starts when a GitHub Release is published, and reads it from the event, changes the same way, and its hook follows `github-release` and names `permissions=contents:write`:

```diff
 on:
-  release:
-    types: [published]
+  workflow_call:
 jobs:
   attach:
-    if: github.event.action == 'published'
     runs-on: ubuntu-latest
     permissions:
       contents: write
     steps:
       - env:
           GH_TOKEN: ${{ github.token }}
-          TAG: ${{ github.event.release.tag_name }}
+          TAG: ${{ github.ref_name }}
         run: gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --pattern '*.tar.gz'
```

Inside a hook, `github.workflow` is the name of `run-<hook>.yml`, and both `inputs` and `github.event.inputs` hold the chain's `release` and `step`, so an input of your workflow named `release` or `step` reads the chain's value. A hook whose workflow asks for a permission its line does not grant does not start: GitHub ends the run as `startup_failure` with no jobs, and shows the cause only on the run's page.

Before it tags a release, `version.yml` checks each hook's workflow at the commit it tags. It refuses one that does not declare `workflow_call`, needs an input, or starts on a tag push, a tag's creation or a GitHub Release, and its log says what to change:

- On the default branch route, it checks the version commit before it pushes the commit and its tags together, so a refused hook lands nothing. Fix the workflow on the default branch, and the next cut releases.
- On the release pull request route, each rebuild of `intentional-release/next` checks the release pull request. A refused hook puts the problem at the top of the pull request's description and fails the run, but does not block the merge. Once the pull request has merged, `version.yml` refuses to tag a landed commit whose hook is refused, every time it runs. Land the fix with an intent for a release unit the release carries, such as `intentional add --release-unit app:patch --message "Run the docs workflow in each release."`, so the next run folds it into the waiting release, then merge the release pull request again.

For every other workflow that starts on a tag push, a tag's creation or a GitHub Release, `version.yml` writes a warning to its job summary, which says what the trigger does at the repository's level, and goes on.

The hooks of one release run at the same time, and the hooks of releases of different units do too; releases of one unit stay in order. When two hooks reach one destination through one concurrency group, as Intentional's two hooks do through the docs publisher, set `queue: max` on that group: by default GitHub keeps one run waiting in a group and cancels it when another arrives, which fails that hook's step until Retry runs it again.

To retry a failed Tracked step, use **Retry** on the Intentional Release check. A working job from a manual dispatch or a direct GitHub rerun stops and points to that check. For a hook, Retry re-runs the whole workflow so the verify job asks again in the same attempt as the hook's work.

To take a newer version of the template, run the same command with `--update`, which replays your recorded answers. Add `--reanswer` to change them.

## Credits

- [Cloudflare Workers](https://developers.cloudflare.com/workers/), with Queues and Durable Objects, run the service.
- [Toha](https://wyrd.foo/docs/toha/) renders the release chain template.
