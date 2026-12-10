# Intentional Release

The release system of Intentional: the Cloudflare Workers service that follows each release from its version tag through a repository's release workflows, and the release chain template that writes those workflows. The service runs at release.intentional.foo.

## Glossary

Terms the CLI and Intentional Release share are defined in the product repository, [wyrd-company/intentional](https://github.com/wyrd-company/intentional):

- [Release](https://github.com/wyrd-company/intentional/blob/main/terms/release.yml): one version of one or more release units of a repository, identified by the repository and its version tag.
- [Release unit](https://github.com/wyrd-company/intentional/blob/main/terms/release-unit.yml): one thing a repository versions and releases together.
- [Release model](https://github.com/wyrd-company/intentional/blob/main/terms/release-model.yml): the committed description of a repository's release units that release processes read.

Terms only Intentional Release uses are defined here:

- [Accountability ladder](docs/terms/accountability-ladder.yml): the levels an owner chooses from for a repository's releases: Versioned, Tracked, Proven and Gated.
- [Adoption setup](docs/terms/adoption-setup.yml): what an owner sets up by hand to adopt the release workflows, beyond committing the rendered files.
- [Dispatch](docs/terms/dispatch.yml): a command from the service to a repository to run the workflow of a release's next step.
- [Dispatch verification](docs/terms/dispatch-verification.yml): the check a workflow makes with the service, at Tracked and above, that a step may run.
- [Gate](docs/terms/gate.yml): a condition a release waits on before its next steps can start.
- [Intentional Release GitHub App](docs/terms/intentional-github-app.yml): the App that connects a repository to the service.
- [Intentional Release Authority](docs/terms/intentional-release-authority.yml): the release authority the service provides for an owner who brings no App.
- [Package index](docs/terms/package-index.yml): a publish target that tells users where to get a release, such as a Homebrew tap.
- [Promotion](docs/terms/promotion.yml): moving a release's one build from staging to production without building it again.
- [Publish target](docs/terms/publish-target.yml): a place a release's packages are published to and its users get them from.
- [Release authority](docs/terms/release-authority.yml): the GitHub App that creates version commits and tags at Proven and above.
- [Release check](docs/terms/release-check.yml): the check run on a release's tagged commit that shows its status and its buttons.
- [Release event](docs/terms/release-event.yml): a message a workflow sends to the service to report a fact about a release.
- [Release hook](docs/terms/release-hook.yml): a workflow of the repository's own that the service runs as a step of each release of one release unit.
- [Release plan](docs/terms/release-plan.yml): what a release contains and where it goes.
- [Release pull request](docs/terms/release-pull-request.yml): the pull request that brings a release's version commit to a default branch that requires pull requests.
- [Release saga](docs/terms/release-saga.yml): the service's long-running record of one release, from which it decides the next step.
- [Release Started](docs/terms/release-started.yml): the release event that opens a release, sent once its version is tagged.
- [Reminder](docs/terms/reminder.yml): a message that tells a release saga to look again at something it is waiting on.
- [Staged file](docs/terms/staged-file.yml): a file from a release's one build, held where it can be tested before it is published.
- [Stand-in registry](docs/terms/stand-in-registry.yml): a registry a smoke test runs in place of the real one.
- [Step](docs/terms/step.yml): one unit of a release's work that one workflow performs.
- [Supersession](docs/terms/supersession.yml): the end of an open release because a newer release carries all its release units.

## Orient

```tree
.
├── src/                       # The service's four Workers (ingress, webhook, consumer, state) and the rules they share
│   ├── saga/                  # The release saga's rules, reaching the outside only through ports.ts
│   └── release-index/         # The release index's rules, apart from its Durable Object in state/
├── templates/release-chain/   # The Toha template that writes a repository's release plan and workflows
├── docs/                      # Design documents: features, technical designs, specifications, assumptions, risks and terms
└── tests/                     # Node tests; tests/support/ holds the fake worlds the saga and index tests drive
```

- Read the [release orchestration design](docs/technical-designs/release-orchestration.yml) for Worker roles, message flow and release state, the [repository trust design](docs/technical-designs/repository-trust.yml) for workflow and webhook authentication, and the [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) for the template.
- Checks: `task check`. [CONTRIBUTING.md](CONTRIBUTING.md) has setup and the rest.
- Product-level documents live in [wyrd-company/intentional](https://github.com/wyrd-company/intentional): the Intentional Release concept, the jobs, the personas and the shared terms. Change them there, not here. A relationship whose slug has no document in `docs/`, such as `intentional-release`, `maintainer`, `approver`, `deliver-changes-users-can-trust` or `release`, names that repository's document.
- A change users can see needs a matching pull request in [wyrd-company/intentional.foo](https://github.com/wyrd-company/intentional.foo), under `docs/user/`, which holds all user documentation.

## Thar be Dragons

- The README's guide to adopting the release chain template has no copy on intentional.foo yet. Until it moves there, update it in the same pull request as a template change.
