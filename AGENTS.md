# Intentional Release

The release system of Intentional: the Cloudflare Workers service that follows each release from its version tag through a repository's release workflows, and the release chain template that writes those workflows. The service runs at release.intentional.foo.

## Glossary

The terms an agent most often gets wrong here. Every term only Intentional Release uses is defined in [`docs/terms/`](docs/terms/); read it before naming a new concept. Terms the CLI shares, such as [release](https://github.com/wyrd-company/intentional/blob/main/terms/release.yml) and [release unit](https://github.com/wyrd-company/intentional/blob/main/terms/release-unit.yml), are defined in the product repository, [wyrd-company/intentional](https://github.com/wyrd-company/intentional).

- [Standalone chain](docs/terms/standalone-chain.yml) and [service chain](docs/terms/service-chain.yml): the two shapes of the release chain. A repository whose publish targets all serve a release at once (a GitHub Release, a Homebrew tap, a GitHub Action's major tag) releases in one workflow run with no service; any other target, such as npm or crates.io, puts it on the service chain. The template derives the shape and does not ask.
- [Accountability ladder](docs/terms/accountability-ladder.yml): the levels an owner chooses for the releases of a repository on the service chain: Versioned, Tracked, Proven and Gated. The template offers Tracked only. The standalone chain has no level.
- [In-flight mark](docs/terms/in-flight-mark.yml): the branch `intentional-release/in-flight` that keeps one release in flight at a time on the standalone chain.
- [Release plan](docs/terms/release-plan.yml): what a release contains and where it goes: its release units, publish targets, deployment environments and gates.
- [Step](docs/terms/step.yml): one unit of a release's work that one workflow performs. A [release hook](docs/terms/release-hook.yml) is a step that runs a workflow of the repository's own.
- [Release saga](docs/terms/release-saga.yml): the service's long-running record of one release, from which it decides the next step. It reacts to [release events](docs/terms/release-event.yml) that workflows send.
- [Dispatch verification](docs/terms/dispatch-verification.yml): the check a workflow makes with the service, at Tracked and above, that a step may run, before it does the step's work.
- [Gate](docs/terms/gate.yml): a condition a release waits on before its next steps can start.
- [Release authority](docs/terms/release-authority.yml): the GitHub App that creates version commits and tags at Proven and above. It is not the [Intentional Release GitHub App](docs/terms/intentional-github-app.yml), which connects a repository to the service; the [Intentional Release Authority](docs/terms/intentional-release-authority.yml) is the release authority the service provides.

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
- This repository versions itself with Intentional: the release units are `service` (`src/`, changelog `CHANGELOG.md`) and `release-chain` (`templates/release-chain/`, changelog `templates/CHANGELOG.md`). A change a user of either can see needs a Change Intent from `intentional add`; [CONTRIBUTING.md](CONTRIBUTING.md) says how. Never edit a version or a changelog section by hand: `intentional apply` writes them.
- Checks: `task check`. [CONTRIBUTING.md](CONTRIBUTING.md) has setup and the rest.
- Product-level documents live in [wyrd-company/intentional](https://github.com/wyrd-company/intentional): the Intentional Release concept, the jobs, the personas and the shared terms. Change them there, not here. A relationship whose slug has no document in `docs/`, such as `intentional-release`, `maintainer`, `approver`, `deliver-changes-users-can-trust` or `release`, names that repository's document.
- A change users can see needs a matching pull request in [wyrd-company/intentional.foo](https://github.com/wyrd-company/intentional.foo), under `docs/user/`, which holds all user documentation.

## Thar be Dragons

- The template's setup list (`templates/release-chain/template.yml`) sends adopters to the README for the Renovate rule that keeps Renovate off the template's Node pin. Keep the rule in the README until the setup list points at intentional.foo for it.
