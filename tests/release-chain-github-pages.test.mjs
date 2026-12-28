import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  actionlint,
  applied,
  assertValidPlan,
  filesIn,
  intentionalModel,
  render,
  scratch,
  setupList,
  template,
} from "./fixtures/release-chain/render.mjs";

const temp = (prefix = "pages-") => mkdtempSync(join(scratch, prefix));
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
const workflowOf = (rendered, file) =>
  JSON.parse(
    execFileSync("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );

describe("GitHub Pages and Cloudflare Static Assets deploy targets", () => {
  test("cloudflare-static-assets omits D1 and compiles to cloudflare-worker pipeline", () => {
    const rendered = applied({
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "cloudflare-static-assets",
      cloudflare_worker_unit: "intentional-docs",
      cloudflare_worker_config: "wrangler.jsonc",
      cloudflare_worker_build: "./.github/actions/build-site",
      cloudflare_worker_verify: "./.github/actions/verify-site",
    });
    actionlint(rendered.target);
    const plan = rendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.deploy, {
      kind: "cloudflare-worker",
      release_unit: "intentional-docs",
    });
    assert.deepEqual(plan.environments, ["staging", "production"]);
    assert.equal(
      plan.workflows["deployed:staging"],
      "deploy-cloudflare-worker.yml",
    );
    assert.equal(
      plan.workflows["deployed:production"],
      "deploy-cloudflare-worker.yml",
    );
    const files = filesIn(rendered.target);
    assert.ok(files.includes(".github/workflows/deploy-cloudflare-worker.yml"));
    assert.ok(!files.includes(".github/workflows/deploy-github-pages.yml"));
    const deploy = workflowOf(rendered, "deploy-cloudflare-worker.yml").jobs;
    assert.equal(deploy.deploy.steps.at(-1).env.D1, "");
  });

  for (const path of [false, "github-environment", "service"]) {
    for (const withSmokeAndVerify of [false, true]) {
      test(`renders valid GitHub Pages workflows (approval=${path}, smoke/verify=${withSmokeAndVerify})`, () => {
        const rendered = applied({
          release_model: intentionalModel,
          targets: [],
          announce: false,
          deploy_target: "github-pages",
          github_pages_unit: "intentional-docs",
          github_pages_build: "./.github/actions/build-site",
          github_pages_smoke: withSmokeAndVerify
            ? "./.github/actions/smoke-site"
            : "",
          github_pages_verify: withSmokeAndVerify
            ? "./.github/actions/verify-site"
            : "",
          approval: !!path,
          ...(path ? { approval_path: path } : {}),
        });
        actionlint(rendered.target);
        execFileSync("shellcheck", [
          join(
            rendered.target,
            ".github/actions/intentional-release/builds/github-pages.sh",
          ),
        ]);
        const files = filesIn(rendered.target);
        assert.ok(files.includes(".github/workflows/deploy-github-pages.yml"));
        assert.ok(
          !files.includes(".github/workflows/deploy-cloudflare-worker.yml"),
        );
        assert.equal(
          files.includes(".github/workflows/smoke.yml"),
          withSmokeAndVerify,
        );

        const plan = rendered.read(".github/intentional/plan.json");
        assertValidPlan(plan, Object.keys(intentionalModel.release_units));
        assert.deepEqual(plan.deploy, {
          kind: "github-pages",
          release_unit: "intentional-docs",
        });
        assert.deepEqual(plan.environments, ["github-pages"]);
        assert.equal(
          plan.workflows["deployed:github-pages"],
          "deploy-github-pages.yml",
        );
        assert.equal(
          plan.workflows["smoked:github-pages"],
          withSmokeAndVerify ? "smoke.yml" : undefined,
        );

        const deploy = workflowOf(rendered, "deploy-github-pages.yml").jobs;
        assert.deepEqual(Object.keys(deploy), ["download", "deploy", "verify"]);
        assert.deepEqual(deploy.download.permissions, { contents: "write" });
        assert.deepEqual(deploy.deploy.permissions, {
          pages: "write",
          "id-token": "write",
        });
        assert.deepEqual(deploy.deploy.environment, {
          name: "github-pages",
          url: "${{ steps.deploy.outputs.page_url }}",
        });
        const uploadStep = deploy.download.steps.find((s) =>
          s.uses?.startsWith("actions/upload-pages-artifact@"),
        );
        assert.equal(uploadStep.with["retention-days"], 30);

        const release = workflowOf(rendered, "release.yml").jobs;
        if (withSmokeAndVerify) {
          assert.ok(release["smoke-github-pages"]);
          assert.equal(
            release["smoke-github-pages"].with.step,
            "smoked:github-pages",
          );
          const smoke = workflowOf(rendered, "smoke.yml").jobs;
          assert.ok(smoke["smoke-github-pages"]);
          assert.deepEqual(smoke["smoke-github-pages"].permissions, {
            contents: "read",
          });
        } else {
          assert.equal(release["smoke-github-pages"], undefined);
        }

        const service = path === "service";
        const finish = service
          ? workflowOf(rendered, "promote.yml").jobs
          : release;
        assert.ok(finish["deploy-github-pages"]);
        assert.deepEqual(finish["deploy-github-pages"].permissions, {
          contents: "write",
          pages: "write",
          "id-token": "write",
        });
        if (service) {
          assert.equal(release["deploy-github-pages"], undefined);
          assert.equal(finish["deploy-github-pages"].needs, "claim");
          if (withSmokeAndVerify) {
            assert.ok(
              release["request-approval"].needs.includes("smoke-github-pages"),
            );
          }
        } else {
          assert.ok(
            finish["deploy-github-pages"].needs.includes("build"),
            "release deploy-github-pages needs build",
          );
        }
        if (path === "github-environment") {
          assert.equal(release.approve.environment, "github-pages");
          assert.equal(
            release.claim.steps.at(-1).env.APPROVAL_ENVIRONMENT,
            "github-pages",
          );
          assert.match(
            rendered.text(".github/workflows/version.yml"),
            /approval-environment: "github-pages"/,
          );
        }
        const setup = setupList(rendered.result).join("\n");
        assert.match(setup, /GitHub Pages/);
        assert.match(setup, /github-pages/);
      });
    }
  }

  test("reserves deploy-github-pages.yml against hook collisions and 33 hook cap", () => {
    const base = {
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "github-pages",
      github_pages_unit: "intentional-docs",
      github_pages_build: "./.github/actions/build-site",
    };
    const collision = render({
      ...base,
      hooks: ["pages deploy-github-pages.yml intentional-docs"],
    });
    assert.notEqual(collision.result.status, "applied");
    assert.match(
      JSON.stringify(collision.result),
      /workflow the template writes/,
    );
    const tooMany = Array.from(
      { length: 34 },
      (_, i) => `h${i} h${i}.yml intentional`,
    );
    assert.match(
      JSON.stringify(render({ ...base, hooks: tooMany }).result),
      /at most 33/,
    );
  });

  test("github-pages.sh packs deterministically and rejects empty dirs, symlinks, and path traversal", () => {
    const rendered = applied({
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "github-pages",
      github_pages_unit: "intentional-docs",
      github_pages_build: "./.github/actions/build-site",
    });
    const helper = join(
      rendered.target,
      ".github/actions/intentional-release/builds/github-pages.sh",
    );

    const dir = temp("pages-pack-");
    const site = join(dir, "site");
    mkdirSync(join(site, "assets"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<h1>Hello</h1>\n");
    writeFileSync(join(site, "assets/app.css"), "body{}\n");
    writeFileSync(join(site, ".nojekyll"), "");

    const archive1 = join(dir, "one.tar.gz");
    const archive2 = join(dir, "two.tar.gz");
    pass(run("bash", [helper, "pack", site, archive1], dir));
    pass(run("bash", [helper, "pack", site, archive2], dir));
    assert.deepEqual(readFileSync(archive1), readFileSync(archive2));

    const out = join(dir, "extracted");
    pass(run("bash", [helper, "extract", archive1, out], dir));
    assert.equal(
      readFileSync(join(out, "index.html"), "utf8"),
      "<h1>Hello</h1>\n",
    );
    assert.equal(readFileSync(join(out, "assets/app.css"), "utf8"), "body{}\n");
    assert.ok(existsSync(join(out, ".nojekyll")));

    // Empty directory refused on pack
    const emptyDir = join(dir, "empty");
    mkdirSync(emptyDir);
    refused(
      run("bash", [helper, "pack", emptyDir, join(dir, "e.tar.gz")], dir),
      /contains no files/,
    );

    // Symlink refused on pack
    const symDir = join(dir, "sym");
    mkdirSync(symDir);
    writeFileSync(join(symDir, "index.html"), "ok");
    symlinkSync("/etc/hosts", join(symDir, "escape"));
    refused(
      run("bash", [helper, "pack", symDir, join(dir, "sym.tar.gz")], dir),
      /only regular files and directories/,
    );

    // Crafted traversal archive refused on extract
    const evilTar = join(dir, "evil.tar.gz");
    pass(
      run(
        "python3",
        [
          "-c",
          `import io, tarfile
with tarfile.open(${JSON.stringify(evilTar)}, "w:gz") as t:
    info = tarfile.TarInfo("../escape.txt")
    data = b"pwn"
    info.size = len(data)
    t.addfile(info, io.BytesIO(data))`,
        ],
        dir,
      ),
    );
    refused(
      run("bash", [helper, "extract", evilTar, join(dir, "evil-out")], dir),
      /parent traversal path/,
    );

    // Crafted symlink archive refused on extract
    const symTar = join(dir, "sym-in-tar.tar.gz");
    pass(
      run(
        "python3",
        [
          "-c",
          `import tarfile
with tarfile.open(${JSON.stringify(symTar)}, "w:gz") as t:
    info = tarfile.TarInfo("link")
    info.type = tarfile.SYMTYPE
    info.linkname = "/etc/passwd"
    t.addfile(info)`,
        ],
        dir,
      ),
    );
    refused(
      run("bash", [helper, "extract", symTar, join(dir, "sym-out")], dir),
      /link entry/,
    );
  });

  test("check-draft.sh and publish-notes.sh always remove github-pages.tar.gz even with KEEP_STAGED_FILES=true", () => {
    const rendered = applied({
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "github-pages",
      github_pages_unit: "intentional-docs",
      github_pages_build: "./.github/actions/build-site",
      keep_staged_files: true,
    });
    const dir = temp("pages-draft-");
    const stagedPayload = JSON.stringify({
      targets: {
        "github-release": {
          files: [
            {
              name: "app.zip",
              sha256: createHash("sha256").update("publish").digest("hex"),
            },
          ],
        },
        "github-pages": {
          files: [
            {
              name: "github-pages.tar.gz",
              sha256: createHash("sha256").update("site-bundle").digest("hex"),
            },
          ],
        },
      },
    });
    writeFileSync(
      join(dir, "assets"),
      JSON.stringify([
        { id: 1, name: "app.zip" },
        { id: 2, name: "github-pages.tar.gz" },
      ]),
    );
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
      echo deleted-pages >>log
      jq 'map(select(.id != 2))' assets >remaining && mv remaining assets
    else printf site-bundle; fi ;;
  *) exit 42 ;;
esac
`,
      { mode: 0o755 },
    );
    pass(
      run(
        "bash",
        [
          join(
            rendered.target,
            ".github/actions/intentional-release/staged/check-draft.sh",
          ),
          "app@1",
        ],
        dir,
        {
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "owner/app",
          STAGED: stagedPayload,
        },
      ),
    );
    assert.equal(readFileSync(join(dir, "log"), "utf8"), "deleted-pages\n");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "assets"), "utf8")), [
      { id: 1, name: "app.zip" },
    ]);
  });

  test("deploy-github-pages.yml verify step enforces a strict wall-clock deadline and caps --max-time", () => {
    const rendered = applied({
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "github-pages",
      github_pages_unit: "intentional-docs",
      github_pages_build: "./.github/actions/build-site",
    });
    const wf = workflowOf(rendered, "deploy-github-pages.yml");
    const verifyRun = wf.jobs.verify.steps[0].run;
    const dir = temp("pages-verify-deadline-");
    const curlLog = join(dir, "curl.log");
    writeFileSync(
      join(dir, "curl"),
      `#!/usr/bin/env bash
echo "$*" >>${JSON.stringify(curlLog)}
sleep 1
printf '000'
`,
      { mode: 0o755 },
    );
    const start = Date.now();
    const result = run("bash", ["-e", "-c", verifyRun], dir, {
      PATH: `${dir}:${process.env.PATH}`,
      TAG: "docs@1.0.0",
      PAGE_URL: "https://example.github.io/docs/",
      VERIFY_TIMEOUT_SECONDS: "2",
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    });
    const elapsedMs = Date.now() - start;
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /within 2s/);
    assert.ok(elapsedMs < 5000, `expected <=5s wall-clock, got ${elapsedMs}ms`);
    const logged = readFileSync(curlLog, "utf8");
    assert.match(logged, /--max-time [12]\b/);
  });

  test("toha apply --update migrates cloudflare_worker: true repositories cleanly to deploy_target", () => {
    // Build a self-contained Git-backed template repository whose first commit
    // models the pre-0.6.0 template (cloudflare_worker: true, version 0.5.10)
    // and whose second commit is the current working tree's template
    // (deploy_target with toha_previous). Avoid reading moving Git refs so the
    // fixture passes on epic branches, on main after merge, and in shallow clones.
    const repo = temp("toha-upgrade-");
    const templateRepo = join(repo, "template-repo");
    const destTpl = join(templateRepo, "templates/release-chain");
    mkdirSync(templateRepo, { recursive: true });
    pass(run("git", ["init", "-b", "main", templateRepo], repo));
    pass(run("git", ["config", "user.name", "Test"], templateRepo));
    pass(
      run("git", ["config", "user.email", "test@example.com"], templateRepo),
    );
    cpSync(template, destTpl, { recursive: true });
    const oldManifestPath = join(destTpl, "template.yml");
    const oldManifest = readFileSync(oldManifestPath, "utf8")
      .replace(/^version:\s*"[^"]+"$/m, 'version: "0.5.10"')
      .replace(
        / {2}- id: deploy_target\n[\s\S]*? {2}- id: has_deploy\n {4}computed: deploy_target != 'none'/,
        `  - id: cloudflare_worker
    type: confirm
    prompt: Deploy a Cloudflare Worker?
    default: false
  - id: is_cloudflare_deploy
    computed: cloudflare_worker
  - id: is_github_pages_deploy
    computed: "false"
  - id: has_deploy
    computed: cloudflare_worker`,
      )
      .replaceAll("deploy_target == 'cloudflare-worker'", "cloudflare_worker");
    assert.ok(
      !oldManifest.includes("deploy_target"),
      "synthetic pre-0.6.0 manifest must not reference deploy_target",
    );
    writeFileSync(oldManifestPath, oldManifest, "utf8");
    for (const rel of [
      "template/.github/workflows/{% if is_cloudflare_deploy %}deploy-cloudflare-worker.yml{% endif %}",
      "template/.github/workflows/build.yml",
    ]) {
      const file = join(destTpl, rel);
      writeFileSync(
        file,
        readFileSync(file, "utf8").replaceAll(
          "deploy_target == 'cloudflare-worker'",
          "cloudflare_worker",
        ),
        "utf8",
      );
    }
    pass(run("git", ["add", "."], templateRepo));
    pass(run("git", ["commit", "-m", "v0.5.10"], templateRepo));

    for (const variant of ["module-worker", "static-site"]) {
      const target = join(repo, `adopter-${variant}`);
      const root = join(repo, `toha-home-${variant}`);
      mkdirSync(target, { recursive: true });
      mkdirSync(join(root, "home"), { recursive: true });
      mkdirSync(join(target, ".intentional"), { recursive: true });
      writeFileSync(
        join(target, ".intentional/release-model.json"),
        JSON.stringify(intentionalModel, null, 2),
      );
      pass(run("git", ["init", "-b", "main", target], repo));
      pass(run("git", ["config", "user.name", "Test"], target));
      pass(run("git", ["config", "user.email", "test@example.com"], target));
      const tohaEnv = {
        ...process.env,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_STATE_HOME: join(root, "state"),
        TOHA_USER_CONFIG: join(root, "config/toha/config.yml"),
        TOHA_CONFIG: join(root, "local.yml"),
      };
      const sourceRef = `file://${templateRepo}#templates/release-chain`;
      const initialAnswers = {
        release_model: intentionalModel,
        targets: [],
        announce: false,
        cloudflare_worker: true,
        cloudflare_worker_unit: "intentional-docs",
        cloudflare_worker_config:
          variant === "static-site" ? "site/wrangler.jsonc" : "wrangler.json",
        cloudflare_worker_build:
          variant === "static-site" ? "./.github/actions/build-site" : "",
        cloudflare_worker_verify: "./.github/actions/verify-site",
        cloudflare_worker_d1: variant === "module-worker" ? "DB" : "",
        environments: "staging production",
      };
      // Apply v0.5.11 template
      const apply1 = spawnSync(
        "toha",
        ["apply", sourceRef, target, "--answers", "-"],
        {
          input: JSON.stringify({
            template: sourceRef,
            answers: initialAnswers,
          }),
          env: tohaEnv,
          encoding: "utf8",
        },
      );
      assert.equal(apply1.status, 0, apply1.stdout + apply1.stderr);
      pass(run("git", ["add", "."], target));
      pass(run("git", ["commit", "-m", "adopt 0.5.11"], target));
    }

    // Commit current working-tree template as commit 2 in templateRepo
    pass(run("git", ["rm", "-rf", "templates/release-chain"], templateRepo));
    cpSync(template, destTpl, { recursive: true });
    pass(run("git", ["add", "."], templateRepo));
    pass(run("git", ["commit", "-m", "v0.6.0"], templateRepo));

    for (const variant of ["module-worker", "static-site"]) {
      const target = join(repo, `adopter-${variant}`);
      const root = join(repo, `toha-home-${variant}`);
      const tohaEnv = {
        ...process.env,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_STATE_HOME: join(root, "state"),
        TOHA_USER_CONFIG: join(root, "config/toha/config.yml"),
        TOHA_CONFIG: join(root, "local.yml"),
      };
      const sourceRef = `file://${templateRepo}#templates/release-chain`;
      const update = spawnSync(
        "toha",
        ["apply", sourceRef, target, "--update", "--answers", "-"],
        {
          input: JSON.stringify({ template: sourceRef, answers: {} }),
          env: tohaEnv,
          encoding: "utf8",
        },
      );
      assert.equal(update.status, 0, update.stdout + update.stderr);
      const result = JSON.parse(update.stdout);
      assert.equal(result.status, "applied");
      assert.ok(
        existsSync(
          join(target, ".github/workflows/deploy-cloudflare-worker.yml"),
        ),
        `${variant} preserved deploy-cloudflare-worker.yml across --update`,
      );
      const plan = JSON.parse(
        readFileSync(join(target, ".github/intentional/plan.json"), "utf8"),
      );
      assert.deepEqual(plan.deploy, {
        kind: "cloudflare-worker",
        release_unit: "intentional-docs",
      });
      assert.deepEqual(plan.environments, ["staging", "production"]);
      const tohaRecord = JSON.parse(
        readFileSync(join(target, ".toha.json"), "utf8"),
      );
      assert.equal(
        tohaRecord.applications[0].answers.deploy_target,
        "cloudflare-worker",
      );
      actionlint(target);
    }
  });
});
