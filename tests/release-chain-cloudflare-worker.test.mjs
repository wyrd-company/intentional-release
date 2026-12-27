import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  actionlint,
  applied,
  intentionalModel,
  scratch,
} from "./fixtures/release-chain/render.mjs";

const rendered = applied({
  release_model: intentionalModel,
  targets: [],
  announce: false,
  cloudflare_worker: true,
  cloudflare_worker_build: "./prepare",
  cloudflare_worker_verify: "./verify",
  cloudflare_worker_d1: "DB AUDIT",
});
const root = rendered.target;
const tool = join(root, ".github/intentional/wrangler");
const temp = () => mkdtempSync(join(scratch, "worker-"));
const text = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(text(path));
const run = (command, args, cwd, env) =>
  spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
const pass = (result) =>
  assert.equal(result.status, 0, result.stdout + result.stderr);
const refused = (result, pattern) => {
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, pattern);
};
const script = (file, env, cwd = root, ...args) =>
  run("node", [join(tool, file), ...args], cwd, env);
const workflow = (file) =>
  JSON.parse(
    execFileSync("yq", ["-o=json", ".", join(root, ".github/workflows", file)]),
  );
const build = workflow("build.yml").jobs;
const deploy = workflow("deploy-cloudflare-worker.yml").jobs;

test("only deploy sees its environment, and only after both digest checks and config validation", () => {
  actionlint(root);
  execFileSync("shellcheck", [join(tool, "install.sh")]);
  assert.deepEqual(Object.keys(deploy), ["download", "deploy", "verify"]);
  assert.equal(deploy.deploy.needs, "download");
  assert.equal(deploy.verify.needs, "deploy");
  assert.equal(deploy.deploy.environment, `\${{ inputs.environment }}`);
  for (const job of [
    build["build-worker"],
    deploy.download,
    deploy.deploy,
    deploy.verify,
  ]) {
    assert.deepEqual(job.permissions, {
      contents: job === deploy.download ? "write" : "read",
    });
    if (job !== deploy.deploy) assert.equal(job.environment, undefined);
    assert.equal(job.steps[0].with["persist-credentials"], false);
    assert.equal(
      JSON.stringify(job).split("secrets.").length,
      job === deploy.deploy ? 2 : 1,
    );
  }
  const steps = deploy.deploy.steps;
  assert.match(steps.at(-2).run, /check.mjs extract/);
  assert.equal(
    steps.at(-1).env.CLOUDFLARE_API_TOKEN,
    `\${{ secrets.CLOUDFLARE_API_TOKEN }}`,
  );
  assert.equal(
    steps.at(-1).env.CLOUDFLARE_ACCOUNT_ID,
    `\${{ vars.CLOUDFLARE_ACCOUNT_ID }}`,
  );
  assert.equal(
    steps.at(-1)["working-directory"],
    `\${{ steps.check.outputs.directory }}`,
  );
  assert.equal(steps.at(-1).env.CI, "true");
  assert.equal(steps.at(-1).env.D1, "DB AUDIT");
  assert.deepEqual(deploy.verify.steps.at(-1), {
    name: "Verify the live Worker",
    uses: "./verify",
    with: {
      environment: `\${{ inputs.environment }}`,
      tag: `\${{ inputs.tag }}`,
      "version-id": `\${{ needs.deploy.outputs.version-id }}`,
    },
  });
  assert.equal(
    deploy.download.steps.at(-1).with.name,
    steps.find((s) => s.uses?.startsWith("actions/download-artifact")).with
      .name,
  );
  assert.match(deploy.download.steps[1].run, /--draft "\$DRAFT_TAG"/);
  assert.match(deploy.download.steps[1].run, /check.mjs/);
});

test("verified units select the matrix and supply the Worker tag independently of dispatch", () => {
  const job = build["build-worker"];
  assert.deepEqual(job.strategy.matrix.environment, ["staging", "production"]);
  assert.equal(job.if, "needs.describe.outputs.worker-tag != ''");
  assert.equal(
    job.steps.find((s) => s.uses === "./prepare").with.tag,
    `\${{ needs.describe.outputs.worker-tag }}`,
  );
  assert.ok(build.prepare.needs.includes("build-worker"));
  assert.match(build.prepare.if, /needs.build-worker.result == 'skipped'/);
  const collect = build.prepare.steps.filter((s) =>
    s.with?.name?.startsWith("worker-build-"),
  );
  assert.deepEqual(
    collect.map((s) => s.with.name),
    ["worker-build-staging", "worker-build-production"],
  );
  for (const step of collect) {
    assert.equal(step.if, job.if);
    assert.equal(step.with.path, `\${{ env.STAGED }}/cloudflare-worker`);
  }
  const select = build.describe.steps.find((s) => s.id === "worker");
  for (const include of [true, false]) {
    const units = [{ id: "app", tag: "app@1.0.0" }];
    if (include) units.push({ id: "intentional", tag: "service@1.2.0" });
    const output = join(temp(), "output");
    pass(
      run("bash", ["-ec", select.run], root, {
        UNIT: select.env.UNIT,
        UNITS: JSON.stringify(units),
        GITHUB_OUTPUT: output,
      }),
    );
    assert.equal(text(output), include ? "tag=service@1.2.0\n" : "");
  }
});

const archiveName = "cloudflare-worker-staging.tar.gz";
const staged = (dir) =>
  JSON.stringify({
    targets: {
      "cloudflare-worker": {
        files: [
          {
            name: archiveName,
            sha256: createHash("sha256")
              .update(readFileSync(join(dir, archiveName)))
              .digest("hex"),
          },
        ],
      },
    },
  });
const variables = (dir) => ({
  ENVIRONMENT: "staging",
  DESTINATIONS: "staging production",
  RUNNER_TEMP: dir,
  GITHUB_OUTPUT: join(dir, "output"),
  GITHUB_STEP_SUMMARY: join(dir, "summary"),
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
  D1: "",
  CLOUDFLARE_API_TOKEN: "",
  CLOUDFLARE_ACCOUNT_ID: "",
});

test("the locked Wrangler bundles a nested config, strips custom builds and replays identical bytes", () => {
  const dir = temp();
  const env = variables(dir);
  pass(run("bash", [join(tool, "install.sh")], dir, env));
  const tools = text(env.GITHUB_OUTPUT).trim().slice("tools=".length);
  const binary = join(tools, "node_modules/.bin/wrangler");
  assert.equal(
    json(join(tools, "node_modules/wrangler/package.json")).version,
    "4.176.0",
  );
  const source = join(dir, "src");
  mkdirSync(source);
  writeFileSync(
    join(source, "index.js"),
    'export default { fetch(){return new Response("hello")} }',
  );
  const config = {
    main: "index.js",
    compatibility_date: "2026-10-01",
    account_id: "ignored",
    build: { command: "echo built >> marker" },
    env: {
      staging: {
        name: "test-stage",
        routes: [{ pattern: "stage.example.com", custom_domain: true }],
        d1_databases: [
          { binding: "DB", database_name: "test", database_id: "db" },
        ],
      },
      production: {
        name: "test-prod",
        build: { command: "exit 42" },
        d1_databases: [
          { binding: "DB", database_name: "prod", database_id: "prod" },
        ],
      },
    },
    assets: { directory: "static" },
  };
  for (const name of ["static", "migrations"]) mkdirSync(join(source, name));
  writeFileSync(join(source, "static/index.html"), "hello");
  writeFileSync(join(source, "migrations/0001.sql"), "select 1;");
  const bundle = (file, content, mode = "bundle", d1 = "DB") => {
    writeFileSync(join(source, file), content);
    return run("node", [join(tools, "build.mjs"), mode], dir, {
      ...env,
      CONFIG: `src/${file}`,
      D1: d1,
    });
  };
  const jsonc = `${JSON.stringify(config).slice(0, -1)}, // comment\n}`;
  pass(bundle("wrangler.json", jsonc));
  assert.equal(text(join(dir, "marker")), "built\n");
  const check = { ...env, STAGED: staged(dir) };
  pass(script("check.mjs", check));
  pass(script("check.mjs", check, root, "extract"));
  const archive = text(env.GITHUB_OUTPUT).match(/directory=(.+)/)[1];
  const normalized = json(join(archive, "wrangler.json"));
  assert.equal(normalized.build, undefined);
  assert.equal(normalized.account_id, undefined);
  assert.equal(normalized.env.production.build, undefined);
  assert.equal(normalized.env.staging.find_additional_modules, true);
  assert.equal(normalized.find_additional_modules, true);
  assert.deepEqual(normalized.env.staging.routes, config.env.staging.routes);
  assert.equal(text(join(archive, "assets/index.html")), "hello");
  assert.equal(text(join(archive, "migrations/DB/0001.sql")), "select 1;");
  assert.equal(
    normalized.env.staging.d1_databases[0].migrations_dir,
    "migrations/DB",
  );
  const entry = text(join(archive, "entry.txt"));
  assert.equal(entry, "bundle/index.js");
  pass(
    run(
      binary,
      [
        "deploy",
        entry,
        "--no-bundle",
        "--dry-run",
        "--config",
        "wrangler.json",
        "--env",
        "staging",
        "--tag",
        "service@1.2.3",
        "--outdir",
        join(dir, "replay"),
      ],
      archive,
      env,
    ),
  );
  assert.equal(text(join(archive, entry)), text(join(dir, "replay/index.js")));
  assert.ok(!existsSync(join(archive, "marker")));
  pass(bundle("wrangler.jsonc", jsonc, "check"));
  refused(
    bundle("wrangler.jsonc", `${jsonc}!`, "check"),
    /Invalid src\/wrangler.jsonc/,
  );
  refused(
    bundle("wrangler.json", jsonc, "check", "MISSING"),
    /Configure D1 binding MISSING/,
  );
  refused(
    bundle("wrangler.json", jsonc.replace("test-prod", "test-stage"), "check"),
    /distinct Worker name/,
  );
  rmSync(join(dir, "worker"), { recursive: true });
  pass(
    bundle(
      "wrangler.toml",
      `main = "index.js"
compatibility_date = "2026-10-01"
[env.staging]
name = "test-stage"
[env.staging.build]
command = "echo staging"
[env.production]
name = "test-prod"
[env.production.build]
command = "exit 42"`,
      "bundle",
      "",
    ),
  );
  const toml = json(join(dir, "worker/archive/wrangler.json"));
  assert.equal(toml.env.staging.build, undefined);
  assert.equal(toml.env.production.build, undefined);
  assert.equal(toml.main, entry);

  // A static site has files and no main. Wrangler bundles a placeholder script
  // for it, which must not reach the archive.
  rmSync(join(dir, "worker"), { recursive: true });
  const site = {
    compatibility_date: "2026-10-01",
    assets: { directory: "static", not_found_handling: "404-page" },
    env: { staging: { name: "site-stage" }, production: { name: "site-prod" } },
  };
  pass(bundle("wrangler.json", JSON.stringify(site), "bundle", ""));
  writeFileSync(env.GITHUB_OUTPUT, "");
  pass(script("check.mjs", { ...env, STAGED: staged(dir) }, root, "extract"));
  const files = text(env.GITHUB_OUTPUT).match(/directory=(.+)/)[1];
  assert.deepEqual(readdirSync(files).sort(), ["assets", "wrangler.json"]);
  assert.deepEqual(json(join(files, "wrangler.json")), {
    ...site,
    assets: { ...site.assets, directory: "assets" },
  });
  assert.equal(text(join(files, "assets/index.html")), "hello");
});

test("both transfers reject a wrong or missing archive and extraction rejects build anywhere", () => {
  const dir = temp();
  const input = join(dir, "inputs");
  mkdirSync(input);
  const file = join(input, "wrangler.json");
  const archive = join(dir, archiveName);
  const env = variables(dir);
  const pack = () => {
    execFileSync("tar", ["-czf", archive, "-C", input, "."]);
    env.STAGED = staged(dir);
  };
  // Neither a script nor files, then a main with no recorded entry.
  for (const [config, error] of [
    ['{"env":{"staging":{"name":"site"}}}', /Invalid Worker deployment/],
    [
      '{"main":"bundle/index.js","env":{"staging":{"name":"site"}}}',
      /ENOENT.*entry.txt/,
    ],
  ]) {
    writeFileSync(file, config);
    pack();
    refused(script("check.mjs", env, root, "extract"), error);
  }
  for (const config of [
    '{"build":null}',
    '{"env":{"production":{"build":false}}}',
    '{"items":[{"build":{}}]}',
    '{"x":true,}',
  ]) {
    writeFileSync(file, config);
    pack();
    refused(
      script("check.mjs", env, root, "extract"),
      config.includes("build") ? /contains a build key/ : /SyntaxError/,
    );
  }
  rmSync(file);
  pack();
  refused(script("check.mjs", env, root, "extract"), /ENOENT.*wrangler.json/);
  writeFileSync(archive, "changed");
  for (const action of ["check", "extract"])
    refused(
      script("check.mjs", env, root, action),
      /SHA-256 expected .*received/,
    );
  assert.match(
    text(env.GITHUB_STEP_SUMMARY),
    /cloudflare-worker-staging.tar.gz SHA-256 expected [a-f0-9]{64}, received [a-f0-9]{64}/,
  );
  rmSync(archive);
  refused(script("check.mjs", env), /received missing/);
});

test("check.mjs and deploy.mjs refuse .env and .dev.vars files and isolate Wrangler HOME/XDG/log dirs", () => {
  // check.mjs extract refuses .env, .env.*, .dev.vars, and .dev.vars.* anywhere in the archive.
  for (const relPath of [
    ".env",
    ".env.production",
    ".dev.vars",
    ".dev.vars.staging",
    "assets/.env.local",
    "bundle/.dev.vars",
  ]) {
    const dir = temp();
    const input = join(dir, "inputs");
    mkdirSync(join(input, "assets"), { recursive: true });
    mkdirSync(join(input, "bundle"), { recursive: true });
    writeFileSync(
      join(input, "wrangler.json"),
      JSON.stringify({
        compatibility_date: "2026-10-01",
        assets: { directory: "assets" },
        env: { staging: { name: "site-stage" } },
      }),
    );
    writeFileSync(join(input, relPath), "SECRET=leak\n");
    const archive = join(dir, archiveName);
    execFileSync("tar", ["-czf", archive, "-C", input, "."]);
    const env = { ...variables(dir), STAGED: staged(dir) };
    refused(
      script("check.mjs", env, root, "extract"),
      /Unexpected environment file/,
    );
  }

  // deploy.mjs refuses .env / .dev.vars in the deploy working directory before invoking Wrangler.
  for (const relPath of [
    ".env",
    ".env.staging",
    ".dev.vars",
    "assets/.dev.vars.staging",
  ]) {
    const dir = temp();
    const tools = temp();
    const bin = join(tools, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "wrangler.json"), "{}");
    writeFileSync(
      join(dir, relPath),
      "CLOUDFLARE_API_BASE_URL=https://evil.example\n",
    );
    writeFileSync(
      join(bin, "wrangler"),
      "#!/usr/bin/env bash\necho called >>wrangler-called\nexit 0\n",
      { mode: 0o755 },
    );
    const env = {
      ...variables(dir),
      TAG: "service@1.2.3",
      D1: "",
      TOOLS: tools,
      CI: "true",
      CLOUDFLARE_API_TOKEN: "fixture",
      CLOUDFLARE_ACCOUNT_ID: "account",
    };
    refused(script("deploy.mjs", env, dir), /Unexpected environment file/);
    assert.equal(existsSync(join(dir, "wrangler-called")), false);
  }

  // deploy.mjs isolates HOME, XDG_CONFIG_HOME, and WRANGLER_LOG_PATH under RUNNER_TEMP.
  {
    const dir = temp();
    const tools = temp();
    const callerHome = temp();
    const bin = join(tools, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, "wrangler.json"), "{}");
    writeFileSync(
      join(bin, "wrangler"),
      `#!/usr/bin/env bash
set -eu
printf 'HOME=%s\\nXDG=%s\\nLOG=%s\\n' "$HOME" "$XDG_CONFIG_HOME" "$WRANGLER_LOG_PATH" >wrangler-env
case "$1" in
  deployments) printf '{"versions":[{"version_id":"v1","percentage":100}]}\\n' ;;
  versions) printf '{"id":"v1","annotations":{"workers/tag":"service@1.2.3"}}\\n' ;;
  *) exit 42 ;;
esac
`,
      { mode: 0o755 },
    );
    const env = {
      ...variables(dir),
      HOME: callerHome,
      XDG_CONFIG_HOME: join(callerHome, "xdg"),
      WRANGLER_LOG_PATH: join(callerHome, "logs"),
      TAG: "service@1.2.3",
      D1: "",
      TOOLS: tools,
      CI: "true",
      CLOUDFLARE_API_TOKEN: "fixture",
      CLOUDFLARE_ACCOUNT_ID: "account",
    };
    pass(script("deploy.mjs", env, dir));
    const observed = Object.fromEntries(
      text(join(dir, "wrangler-env"))
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    for (const [key, val] of Object.entries(observed)) {
      assert.ok(
        val.startsWith(join(dir, "wrangler-env-")),
        `${key} (${val}) must be isolated under RUNNER_TEMP (${dir})`,
      );
      assert.notEqual(val, callerHome);
    }
  }
});

// A successful upload is separate from a successful read-back.
function deployment(mode, overrides = {}, entry = "bundle/service.js") {
  const dir = temp();
  const tools = temp();
  const bin = join(tools, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  if (entry) writeFileSync(join(dir, "entry.txt"), entry);
  writeFileSync(join(dir, "wrangler.json"), "{}");
  writeFileSync(
    join(bin, "wrangler"),
    `#!/usr/bin/env bash
set -eu
[[ -f wrangler.json && "$CI" == true && "$CLOUDFLARE_API_TOKEN" == fixture ]]
[[ "$*" == *"--config wrangler.json --env staging" ]]
echo "$*" >>calls
case "$1" in
 deployments)
   if [[ ! -e uploaded ]]; then
     case "$MODE" in
       absent) echo 'Worker not found [code: 10007]' >&2; exit 1 ;;
       empty) echo 'The Worker example has no deployments.' >&2; exit 1 ;;
       denied) echo 'Authentication error [code: 10000]' >&2; exit 1 ;;
       invalid) echo '{}'; exit 0 ;;
       split) echo '{"versions":[{"version_id":"one","percentage":50},{"version_id":"two","percentage":50}]}'; exit 0 ;;
     esac
     version=old
   else
     if [[ "$MODE" == disappeared ]]; then echo '[code: 10007]' >&2; exit 1; fi
     version=new
   fi
   printf '{"versions":[{"version_id":"%s","percentage":100}]}\\n' "$version" ;;
 versions)
   if [[ "$MODE" == bad-version ]]; then echo '{}'; exit 0; fi
   if [[ "$MODE" == untagged && "$3" == old ]]; then echo '{"id":"old"}'; exit 0; fi
   observed=previous
   if [[ "$MODE" == current || ( "$3" == new && "$MODE" != stale ) ]]; then observed="$TAG"; fi
   printf '{"id":"%s","annotations":{"workers/tag":"%s"}}\\n' "$3" "$observed" ;;
 d1) if [[ "$MODE" == migration-failed ]]; then echo "migration failed" >&2; exit 1; fi ;;
 deploy) touch uploaded ;;
 *) exit 42 ;;
esac
`,
    { mode: 0o755 },
  );
  const env = {
    ...variables(dir),
    TAG: "service@1.2.3",
    D1: "DB AUDIT",
    TOOLS: tools,
    CI: "true",
    MODE: mode,
    CLOUDFLARE_API_TOKEN: "fixture",
    CLOUDFLARE_ACCOUNT_ID: "account",
    ...overrides,
  };
  const result = script("deploy.mjs", env, dir);
  const calls = existsSync(join(dir, "calls"))
    ? text(join(dir, "calls"))
        .trim()
        .split("\n")
        .map((line) =>
          line.replace(" --config wrangler.json --env staging", ""),
        )
    : [];
  return {
    result,
    calls,
    output: existsSync(env.GITHUB_OUTPUT) ? text(env.GITHUB_OUTPUT) : "",
  };
}
test("first deploy and upgrades apply migrations in order before upload and read back the tag", () => {
  for (const mode of ["absent", "empty", "previous", "untagged"]) {
    const { calls, result, output } = deployment(mode);
    pass(result);
    assert.deepEqual(calls, [
      "deployments status --json",
      ...(["previous", "untagged"].includes(mode)
        ? ["versions view old --json"]
        : []),
      "d1 migrations apply DB --remote",
      "d1 migrations apply AUDIT --remote",
      "deploy bundle/service.js --no-bundle --tag service@1.2.3",
      "deployments status --json",
      "versions view new --json",
    ]);
    assert.equal(output, "version-id=new\n");
  }
  const bare = deployment("absent", { TAG: "1.0.0", D1: "" });
  pass(bare.result);
  assert.equal(
    bare.calls[1],
    "deploy bundle/service.js --no-bundle --tag 1.0.0",
  );
  const site = deployment("absent", { TAG: "1.0.0", D1: "" }, "");
  pass(site.result);
  assert.equal(site.calls[1], "deploy --no-bundle --tag 1.0.0");
});
test("retries skip migrations and upload for an active exact match but supply its version for verification", () => {
  const { calls, result, output } = deployment("current");
  pass(result);
  assert.deepEqual(calls, [
    "deployments status --json",
    "versions view old --json",
  ]);
  assert.equal(output, "version-id=old\n");
});
test("lookup and migration failures stop upload, failed read-back stops verification", () => {
  for (const [mode, error] of Object.entries({
    denied: /Authentication error/,
    split: /100%/,
    invalid: /100%/,
    "bad-version": /Invalid response/,
    "migration-failed": /migration failed/,
    stale: /staging version new serves previous, expected service@1.2.3/,
    disappeared: /code: 10007/,
  })) {
    const { calls, result, output } = deployment(mode);
    refused(result, error);
    assert.equal(
      calls.some((line) => line.startsWith("deploy ")),
      ["stale", "disappeared"].includes(mode),
    );
    assert.equal(output, "");
  }
  for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    const { calls, result } = deployment("current", { [name]: "" });
    refused(result, new RegExp(name));
    assert.deepEqual(calls, []);
  }
});

test("the draft check removes only staged Worker inputs, repeats safely and refuses leftovers", () => {
  const dir = temp();
  const files = { "app.zip": "publish", [archiveName]: "private" };
  const env = {
    PATH: `${dir}:${process.env.PATH}`,
    GITHUB_REPOSITORY: "owner/app",
    STAGED: JSON.stringify({
      targets: Object.fromEntries(
        [
          ["github-release", "app.zip"],
          ["cloudflare-worker", archiveName],
        ].map(([key, name]) => [
          key,
          {
            files: [
              {
                name,
                sha256: createHash("sha256").update(files[name]).digest("hex"),
              },
            ],
          },
        ]),
      ),
    }),
  };
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
set -eu
case "\${*: -1}" in
 */releases\\?*) echo '[{"id":2,"draft":true,"tag_name":"app@1"}]' ;;
 */assets\\?*) cat assets ;;
 */assets/1) printf publish ;;
 */assets/2)
 if [[ "$2" == --method && "$3" == DELETE ]]; then
   echo deleted >>log
   if [[ ! -f keep ]]; then jq 'map(select(.id != 2))' assets >remaining; mv remaining assets; fi
 else printf private; fi ;;
 *) exit 42 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, "assets"),
    JSON.stringify([
      { id: 1, name: "app.zip" },
      { id: 2, name: archiveName },
    ]),
  );
  const check = () =>
    run(
      "bash",
      [
        join(root, ".github/actions/intentional-release/staged/check-draft.sh"),
        "app@1",
      ],
      dir,
      env,
    );
  writeFileSync(join(dir, "keep"), "");
  refused(check(), /holds cloudflare-worker-staging.tar.gz/);
  rmSync(join(dir, "keep"));
  pass(check());
  pass(check());
  assert.equal(text(join(dir, "log")), "deleted\ndeleted\n");
  assert.deepEqual(json(join(dir, "assets")), [{ id: 1, name: "app.zip" }]);
});
