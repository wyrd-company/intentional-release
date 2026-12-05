# Intentional Release

Intentional Release follows a tagged release through its build, test and publish workflows. Start with the [release orchestration design](docs/technical-designs/release-orchestration.yml) for Worker roles, message flow and release state. Read the [repository trust design](docs/technical-designs/repository-trust.yml) for workflow and webhook authentication.

- `src/ingress/` receives events from release workflows, and `src/webhook/` receives GitHub App webhooks.
- `src/consumer/` consumes `release-messages`. `src/state/` hosts the [release saga](docs/terms/release-saga.yml) and the repository's release index as Durable Objects.
- `tests/` exercises the bindings from the Workers' Wrangler configurations.

Follow the [local setup in the README](README.md#local-development). Run `task build`, `task typecheck`, `task lint` and `task test` individually or use `task check` to run the pull request checks together.
