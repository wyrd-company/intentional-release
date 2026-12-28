// Renders templates/release-chain with Toha, as a maintainer adopting a
// repository would, and checks what it writes against the message
// specification. Shared by the template's tests.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

export const template = fileURLToPath(
  new URL("../../../templates/release-chain", import.meta.url),
);
// The folder of the template's actions, which it renders into
// .github/actions/intentional-release.
export const templateActions = join(
  template,
  "template/.github/actions/intentional-release",
);

export const fixturePath = (name) =>
  fileURLToPath(new URL(name, import.meta.url));
export const fixture = (name) =>
  JSON.parse(readFileSync(fixturePath(name), "utf8"));

// Intentional's release model, from wyrd-company/intentional 0.5.1.
export const intentionalModel = fixture("intentional-release-model.json");
export const intentionalAnswers = fixture("intentional-answers.json");

export const schema = JSON.parse(
  readFileSync(
    new URL(
      "../../../docs/specifications/release-approval.schema.v4.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addSchema(schema);
export const validator = (definition) => {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  assert.ok(validate, `the schema defines ${definition}`);
  return (value) => {
    assert.ok(validate(value), ajv.errorsText(validate.errors));
  };
};

export const scratch = mkdtempSync(join(tmpdir(), "release-chain-template-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// Toha reads its configuration, registry and staged interviews from these,
// so a run never sees the caller's.
const isolated = (root) => ({
  ...process.env,
  HOME: join(root, "home"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_STATE_HOME: join(root, "state"),
  TOHA_USER_CONFIG: join(root, "config", "toha", "config.yml"),
  TOHA_CONFIG: join(root, "local.yml"),
});

let runs = 0;

// Applies the template, or the copy of it given, with the scripted route, to
// a new, empty Git repository or to the repository given, and returns Toha's
// result document and what it wrote. With update, Toha updates the target from
// its record of an earlier run, whose root holds that record.
export const render = (
  answers,
  {
    modelFile,
    target,
    templateCopy = template,
    root,
    update = false,
    force = false,
  } = {},
) => {
  if (!root) {
    runs += 1;
    root = join(scratch, `run-${runs}`);
  }
  mkdirSync(join(root, "home"), { recursive: true });
  if (!target) {
    target = join(root, "repository");
    mkdirSync(target, { recursive: true });
    const git = spawnSync("git", ["init", "--quiet", target]);
    assert.equal(git.status, 0, `git init: ${git.stderr}`);
  }
  if (modelFile) {
    mkdirSync(join(target, ".intentional"));
    copyFileSync(
      fixturePath("intentional-release-model.json"),
      join(target, ".intentional", "release-model.json"),
    );
  }
  const toha = spawnSync(
    "toha",
    [
      "apply",
      templateCopy,
      target,
      "--answers",
      "-",
      ...(update ? ["--update"] : []),
      ...(force ? ["--force"] : []),
    ],
    {
      input: JSON.stringify({ template: templateCopy, answers }),
      env: isolated(root),
      encoding: "utf8",
    },
  );
  assert.ifError(toha.error);
  assert.ok(
    toha.stdout.trim().startsWith("{"),
    `toha wrote a result document: ${toha.stdout}${toha.stderr}`,
  );
  const result = JSON.parse(toha.stdout);
  const read = (path) => JSON.parse(readFileSync(join(target, path), "utf8"));
  const text = (path) => readFileSync(join(target, path), "utf8");
  return { exit: toha.status, result, root, target, read, text };
};

// Checks the workflows rendered in the folder given with actionlint, which
// also runs ShellCheck on their run: scripts. actionlint 1.7.12 does not know
// the concurrency key queue, which standalone workflows set and GitHub
// accepts (rhysd/actionlint#654), so that one message is ignored.
export const actionlint = (directory) => {
  const result = spawnSync(
    "actionlint",
    [
      "-no-color",
      "-ignore",
      'unexpected key "queue" for "concurrency" section',
    ],
    { cwd: directory, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(
    result.status,
    0,
    `actionlint: ${result.stdout}${result.stderr}`,
  );
};

export const applied = (answers, options) => {
  const run = render(answers, options);
  assert.equal(
    run.exit,
    0,
    `toha applied the template: ${JSON.stringify(run.result, null, 2)}`,
  );
  assert.equal(run.result.status, "applied");
  return run;
};

// The actions folder of a repository rendered with the answers given, for the
// actions that import a module of another folder of the template, such as the
// stage action, which imports service.mjs.
const renderedActions = new Map();
export const actionsRenderedFor = (answers) => {
  const key = JSON.stringify(answers);
  if (!renderedActions.has(key)) {
    const { target } = applied({ release_model: intentionalModel, ...answers });
    renderedActions.set(
      key,
      join(target, ".github/actions/intentional-release"),
    );
  }
  return renderedActions.get(key);
};

export const filesIn = (directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .filter((path) => !path.startsWith(".git/"))
    .sort();

const registryUrl = /^https:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/;
const relativePath = /^[^/\s][^\s]*$/;
const ghcrImage =
  /^(?!ghcr\.io\/)[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;

// The rules of the specification's validation-criteria that the plan-data
// schema cannot state, for the plan data the standalone chain renders, which
// carries no gates or approval. Plan data names release units of the
// repository's release model, where a plan names the units it carries.
export const planProblems = (plan, releaseUnits) => {
  const problems = [];
  const targets = Object.entries(plan.targets);
  if ("environments" in plan && !Array.isArray(plan.environments)) {
    problems.push(`environments must be an array: ${plan.environments}`);
  }
  const environments = Array.isArray(plan.environments)
    ? plan.environments
    : [];
  if (plan.deploy) {
    if (!releaseUnits.includes(plan.deploy.release_unit))
      problems.push("Deploy target deploys an unknown unit");
    if (plan.deploy.kind === "github-pages") {
      if (environments.length !== 1 || environments[0] !== "github-pages")
        problems.push("github-pages must deploy to github-pages alone");
    } else if (environments.at(-1) !== "production") {
      problems.push("production must be last");
    }
    if (plan.deploy.kind in plan.targets)
      problems.push("a publisher shares the deploy key");
  }
  for (const [name, target] of targets) {
    if (!releaseUnits.includes(target.release_unit)) {
      problems.push(`${name} names release unit ${target.release_unit}`);
    }
    if (target.kind === "npm" || target.kind === "crates-io") {
      const registry = target.consumer_path?.registry;
      if (typeof registry !== "string" || !registryUrl.test(registry)) {
        problems.push(`${name} has invalid registry URL ${registry}`);
      }
    }
    if (target.kind === "pypi") {
      const registry = target.consumer_path?.registry;
      if (
        registry !== "https://pypi.org" &&
        registry !== "https://test.pypi.org"
      ) {
        problems.push(`${name} has invalid PyPI registry URL ${registry}`);
      }
      const seen = new Set();
      for (const pkg of target.consumer_path?.packages ?? []) {
        const norm = pkg.toLowerCase().replace(/[-_.]+/g, "-");
        if (seen.has(norm)) {
          problems.push(`${name} has duplicate PEP 503 package ${pkg}`);
        }
        seen.add(norm);
      }
      if (plan.workflows[`published:${name}`] !== "publish-pypi.yml") {
        problems.push(`${name} must use publish-pypi.yml`);
      }
    }
    if (target.kind === "nuget") {
      if (
        target.consumer_path?.registry !== "https://api.nuget.org/v3/index.json"
      ) {
        problems.push(
          `${name} has invalid NuGet registry URL ${target.consumer_path?.registry}`,
        );
      }
      const seen = new Set();
      for (const pkg of target.consumer_path?.packages ?? []) {
        const norm = pkg.toLowerCase();
        if (seen.has(norm)) {
          problems.push(`${name} has duplicate NuGet package ${pkg}`);
        }
        seen.add(norm);
      }
      if (plan.workflows[`published:${name}`] !== "publish-nuget.yml") {
        problems.push(`${name} must use publish-nuget.yml`);
      }
    }
    if (target.kind === "homebrew" || target.kind === "scoop") {
      const formulaPath = target.consumer_path?.path;
      const label =
        target.kind === "homebrew" ? "formula path" : "manifest path";
      if (
        typeof formulaPath !== "string" ||
        !relativePath.test(formulaPath) ||
        formulaPath.includes("\\") ||
        formulaPath.split("/").includes("..")
      ) {
        problems.push(`${name} has invalid ${label} ${formulaPath}`);
      }
    }
    if (target.kind === "chocolatey") {
      if (
        target.consumer_path?.registry !==
        "https://community.chocolatey.org/api/v2/"
      ) {
        problems.push(
          `${name} has invalid Chocolatey registry URL ${target.consumer_path?.registry}`,
        );
      }
      const seen = new Set();
      for (const pkg of target.consumer_path?.packages ?? []) {
        const norm = pkg.toLowerCase();
        if (seen.has(norm)) {
          problems.push(`${name} has duplicate Chocolatey package ${pkg}`);
        }
        seen.add(norm);
      }
      if (plan.workflows[`published:${name}`] !== "publish-chocolatey.yml") {
        problems.push(`${name} must use publish-chocolatey.yml`);
      }
    }
    if (target.kind === "scoop") {
      if (plan.workflows[`published:${name}`] !== "publish-scoop.yml") {
        problems.push(`${name} must use publish-scoop.yml`);
      }
    }
    if (target.kind === "winget") {
      if (plan.workflows[`published:${name}`] !== "publish-winget.yml") {
        problems.push(`${name} must use publish-winget.yml`);
      }
    }
    if (target.kind === "ghcr") {
      const registry = target.consumer_path?.registry;
      const image = target.consumer_path?.image;
      if (registry !== "ghcr.io") {
        problems.push(`${name} has invalid GHCR registry ${registry}`);
      }
      if (typeof image !== "string" || !ghcrImage.test(image)) {
        problems.push(`${name} has invalid GHCR image ${image}`);
      }
    }
    if (target.kind === "devcontainer-feature") {
      const {
        registry,
        namespace,
        feature_id: id,
      } = target.consumer_path ?? {};
      if (registry !== "ghcr.io") {
        problems.push(`${name} has invalid Feature registry ${registry}`);
      }
      if (typeof namespace !== "string" || !ghcrImage.test(namespace)) {
        problems.push(`${name} has invalid Feature namespace ${namespace}`);
      }
      if (
        typeof id !== "string" ||
        !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(id)
      ) {
        problems.push(`${name} has invalid Feature ID ${id}`);
      }
    }
    for (const followed of target.follows) {
      if (followed === name || !(followed in plan.targets)) {
        problems.push(`${name} follows ${followed}, which is no other target`);
      }
    }
  }
  const followsItself = (name, seen = []) =>
    seen.includes(name) ||
    (plan.targets[name]?.follows ?? []).some((followed) =>
      followsItself(followed, [...seen, name]),
    );
  for (const [name] of targets) {
    if (followsItself(name)) problems.push(`${name} follows itself`);
  }
  const steps = ["built"];
  const expectedDeployWorkflow =
    plan.deploy?.kind === "github-pages"
      ? "deploy-github-pages.yml"
      : "deploy-cloudflare-worker.yml";
  for (const name of environments) {
    steps.push(`deployed:${name}`);
    if (plan.workflows[`deployed:${name}`] !== expectedDeployWorkflow)
      problems.push(`wrong deployment workflow for ${name}`);
  }
  if (
    plan.deploy?.kind === "github-pages" &&
    "smoked:github-pages" in plan.workflows
  ) {
    steps.push("smoked:github-pages");
    if (plan.workflows["smoked:github-pages"] !== "smoke.yml")
      problems.push("wrong smoke workflow for github-pages");
  }
  for (const [name] of targets)
    steps.push(`smoked:${name}`, `published:${name}`);
  for (const [name, hook] of Object.entries(plan.hooks ?? {})) {
    if (!releaseUnits.includes(hook.release_unit)) {
      problems.push(`hook ${name} names release unit ${hook.release_unit}`);
    }
    for (const followed of hook.follows) {
      if (!(followed in plan.targets)) {
        problems.push(`hook ${name} follows ${followed}, which is no target`);
      }
    }
    steps.push(`ran:${name}`);
  }
  const named = Object.keys(plan.workflows).filter(
    (step) => step !== "announced",
  );
  if (named.sort().join() !== steps.sort().join()) {
    problems.push(`workflows name ${named}, not the steps ${steps}`);
  }
  return problems;
};

// The standalone chain's plan data conforms to release-approval.schema.v3.json's
// plan-data definition and must carry no legacy level, gates or approval fields.
const standaloneSchema = structuredClone(schema);
standaloneSchema.$id = `${schema.$id}/standalone-plan-data`;
const standalonePlanData = standaloneSchema.$defs["plan-data"];
for (const field of ["level", "gates", "approval"]) {
  standalonePlanData.properties[field] = false;
}
ajv.addSchema(standaloneSchema);
const validateStandalonePlanData = ajv.getSchema(
  `${standaloneSchema.$id}#/$defs/plan-data`,
);
export const assertValidPlan = (plan, releaseUnits) => {
  assert.ok(
    validateStandalonePlanData(plan),
    ajv.errorsText(validateStandalonePlanData.errors),
  );
  assert.deepEqual(planProblems(plan, releaseUnits), []);
};

// The adoption setup the after-apply message lists, one item per line.
export const setupList = (result) =>
  result.messages
    .at(-1)
    .split("\n")
    .filter((line) => line.startsWith("- "));
