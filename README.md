# Intentional Release

Intentional release apparatus. The service follows a release from its version tag through the workflows that build, test and publish it. See the [release orchestration design](docs/technical-designs/release-orchestration.yml).

## Local development

Use the Node.js version in [.node-version](.node-version) and [Task](https://taskfile.dev/installation/) 3.55.0. Corepack reads the pnpm version from [package.json](package.json).

```sh
corepack enable
task setup
task check
```

| Command          | Result                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------- |
| `task build`     | Bundles all four Workers into `dist/` using Wrangler's dry run.                         |
| `task typecheck` | Generates the Cloudflare runtime types and checks the TypeScript.                       |
| `task lint`      | Checks lint and formatting with Biome.                                                  |
| `task test`      | Runs the Workers locally and exercises queue delivery and both Durable Object bindings. |
| `task dev`       | Starts the local Wrangler runtime with the ingress Worker as the HTTP entry point.      |

The service currently has placeholder handlers. The Workers use Wrangler for bundling and Miniflare for the local runtime.
