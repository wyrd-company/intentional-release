# Intentional Release

The release system of Intentional: the release chain template that writes a repository's release workflows, and the Cloudflare Workers approval service at `release.intentional.foo` that provides human approval for private repositories on GitHub plans without environment required reviewers.

## Glossary

The terms an agent most often gets wrong here. Every term only Intentional Release uses is defined in [`docs/terms/`](docs/terms/); read it before naming a new concept. Terms the CLI shares, such as [release](https://github.com/wyrd-company/intentional/blob/main/terms/release.yml) and [release unit](https://github.com/wyrd-company/intentional/blob/main/terms/release-unit.yml), are defined in the product repository, [wyrd-company/intentional](https://github.com/wyrd-company/intentional).

- [Standalone chain](docs/terms/standalone-chain.yml): the release chain the template renders into every repository: one release in flight at a time, waiting inside the run for npm and crates.io to serve what it published, with optional human approval before production (GitHub environment reviewers with no service for public repositories, or the approval service for private repositories on GitHub Free, Pro or Team plans). The [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) defines it.
- [In-flight mark](docs/terms/in-flight-mark.yml): the branch `intentional-release/in-flight` that keeps one release in flight at a time, including while waiting for approval.
- [Release plan](docs/terms/release-plan.yml): what a release contains and where it goes: its release units, publish targets and release hooks.
- [Step](docs/terms/step.yml): one unit of a release's work that one workflow performs. A [release hook](docs/terms/release-hook.yml) is a step that runs a workflow of the repository's own.
- [Gate](docs/terms/gate.yml): a condition a release waits on before its next steps start, such as passing smoke tests or receiving human approval.
- [Release check](docs/terms/release-check.yml): the `Intentional Release` GitHub check run on a tagged commit, used on the service-approval path for Approve production, Retry and Abandon actions.
- [Release authority](docs/terms/release-authority.yml): a dedicated GitHub App identity for pushing version commits and tags in place of `GITHUB_TOKEN`, distinct from the [Intentional Release GitHub App](docs/terms/intentional-github-app.yml) (which connects a repository on the service-approval path to the approval service). The standalone chain uses `GITHUB_TOKEN`.

## Orient

```tree
.
├── src/                       # The approval service Worker and its tests' domain modules
├── templates/release-chain/   # The Toha template that writes a repository's release plan and workflows
├── docs/                      # Design documents: features, technical designs, specifications, assumptions, risks and terms
└── tests/                     # Node tests for the template, schemas and service
```

- Read the [release workflow templates design](docs/technical-designs/release-workflow-templates.yml) for the template and both approval paths, the [release orchestration design](docs/technical-designs/release-orchestration.yml) for the approval service Worker and Durable Objects, and the [repository trust design](docs/technical-designs/repository-trust.yml) for OIDC authentication, webhook verification and the account allowlist.
- This repository versions itself with Intentional: the release units are `service` (`src/`, changelog `CHANGELOG.md`) and `release-chain` (`templates/release-chain/`, changelog `templates/CHANGELOG.md`). A change a user of either can see needs a Change Intent from `intentional add`; [CONTRIBUTING.md](CONTRIBUTING.md) says how. Never edit a version or a changelog section by hand: `intentional apply` writes them.
- Checks: `task check`. [CONTRIBUTING.md](CONTRIBUTING.md) has setup and the rest.
- Product-level documents live in [wyrd-company/intentional](https://github.com/wyrd-company/intentional): the Intentional Release concept, the jobs, the personas and the shared terms. Change them there, not here. A relationship whose slug has no document in `docs/`, such as `intentional-release`, `maintainer`, `approver`, `deliver-changes-users-can-trust` or `release`, names that repository's document.
- A change users can see needs a matching pull request in [wyrd-company/intentional.foo](https://github.com/wyrd-company/intentional.foo), under `docs/user/`, which holds all user documentation.

## Thar be Dragons

- The template's setup list (`templates/release-chain/template.yml`) sends adopters to the README for the Renovate rule that keeps Renovate off the template's Node pin. Keep the rule in the README until the setup list points at intentional.foo for it.
