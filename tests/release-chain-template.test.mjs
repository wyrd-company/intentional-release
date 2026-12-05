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
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

// Renders templates/release-chain with Toha, as a maintainer adopting a
// repository would, and checks the plan data it writes against the message
// specification: the plan-data schema and the plan rules of its
// validation-criteria.

const template = fileURLToPath(
  new URL("../templates/release-chain", import.meta.url),
);
const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`fixtures/release-chain/${name}`, import.meta.url),
      "utf8",
    ),
  );
// Intentional's release model, from wyrd-company/intentional 0.5.1.
const intentionalModel = fixture("intentional-release-model.json");
const intentionalAnswers = fixture("intentional-answers.json");

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-messages.schema.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addSchema(schema);
const validatePlanData = ajv.getSchema(`${schema.$id}#/$defs/plan-data`);

const scratch = mkdtempSync(join(tmpdir(), "release-chain-template-"));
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

// Applies the template to a new, empty Git repository with the scripted
// route, and returns Toha's result document and what it wrote.
const render = (answers, { modelFile } = {}) => {
  runs += 1;
  const root = join(scratch, `run-${runs}`);
  const target = join(root, "repository");
  mkdirSync(join(root, "home"), { recursive: true });
  mkdirSync(target, { recursive: true });
  const git = spawnSync("git", ["init", "--quiet", target]);
  assert.equal(git.status, 0, `git init: ${git.stderr}`);
  if (modelFile) {
    mkdirSync(join(target, ".intentional"));
    copyFileSync(
      fileURLToPath(
        new URL(
          "fixtures/release-chain/intentional-release-model.json",
          import.meta.url,
        ),
      ),
      join(target, ".intentional", "release-model.json"),
    );
  }
  const toha = spawnSync(
    "toha",
    ["apply", template, target, "--answers", "-"],
    {
      input: JSON.stringify({ template, answers }),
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
  return { exit: toha.status, result, target, read };
};

const applied = (answers, options) => {
  const run = render(answers, options);
  assert.equal(
    run.exit,
    0,
    `toha applied the template: ${JSON.stringify(run.result, null, 2)}`,
  );
  assert.equal(run.result.status, "applied");
  return run;
};

const filesIn = (directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .filter((path) => !path.startsWith(".git/"))
    .sort();

// The rules of the specification's validation-criteria that the plan-data
// schema cannot state. Plan data names release units of the repository's
// release model, where a plan names the units it carries.
const planProblems = (plan, releaseUnits) => {
  const problems = [];
  const targets = Object.entries(plan.targets);
  const names = [
    ...targets.map(([name]) => name),
    ...plan.environments.map(({ name }) => name),
  ];
  if (new Set(names).size !== names.length) {
    problems.push(`environment and target names repeat: ${names}`);
  }
  for (const [name, target] of targets) {
    if (!releaseUnits.includes(target.release_unit)) {
      problems.push(`${name} names release unit ${target.release_unit}`);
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
  if (plan.gates.includes("publish-verification") !== targets.length > 0) {
    problems.push("publish-verification is not exactly where a target is");
  }
  const steps = ["built"];
  for (const { name, kind } of plan.environments) {
    steps.push(
      kind === "staging" ? `staged:${name}` : `deployed:${name}`,
      `smoked:${name}`,
    );
  }
  for (const [name] of targets)
    steps.push(`smoked:${name}`, `published:${name}`);
  if (plan.approval === "environment-reviewers") steps.push("approved");
  const named = Object.keys(plan.workflows).filter(
    (step) => step !== "announced",
  );
  if (named.sort().join() !== steps.sort().join()) {
    problems.push(`workflows name ${named}, not the steps ${steps}`);
  }
  return problems;
};

const assertValidPlan = (plan, releaseUnits) => {
  assert.ok(validatePlanData(plan), ajv.errorsText(validatePlanData.errors));
  assert.deepEqual(planProblems(plan, releaseUnits), []);
};

// The adoption setup the after-apply message lists, one item per line.
const setupList = (result) =>
  result.messages
    .at(-1)
    .split("\n")
    .filter((line) => line.startsWith("- "));

const intentionalPlan = {
  level: "tracked",
  targets: {
    "github-release": {
      kind: "github-release",
      release_unit: "intentional",
      follows: [],
      consumer_path: {},
    },
    "crates-io": {
      kind: "crates-io",
      release_unit: "intentional",
      follows: [],
      consumer_path: {
        registry: "https://index.crates.io",
        packages: ["intentional-core", "intentional-cli"],
      },
    },
    npm: {
      kind: "npm",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        registry: "https://registry.npmjs.org",
        packages: ["@wyrd-company/intentional"],
      },
    },
    homebrew: {
      kind: "homebrew",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        repository: "wyrd-company/homebrew-tools",
        path: "Formula/intentional.rb",
      },
    },
  },
  environments: [],
  gates: [
    "all-smoked",
    "release-order",
    "publish-verification",
    "release-complete",
  ],
  workflows: {
    built: "release.yml",
    "smoked:github-release": "smoke.yml",
    "smoked:crates-io": "smoke.yml",
    "smoked:npm": "smoke.yml",
    "smoked:homebrew": "smoke.yml",
    "published:github-release": "publish-github-release.yml",
    "published:crates-io": "publish-crates-io.yml",
    "published:npm": "publish-npm.yml",
    "published:homebrew": "publish-homebrew.yml",
    announced: "announce.yml",
  },
};

const intentionalSetup = [
  "- Install the Intentional GitHub App on this repository. Installing it registers the repository with Intentional Release.",
  "- On crates.io, add a trusted publisher for this repository and the workflow publish-crates-io.yml to each crate: intentional-core, intentional-cli.",
  "- On npmjs.com, add a trusted publisher for this repository and the workflow publish-npm.yml to each package: @wyrd-company/intentional.",
  "- Let publish-homebrew.yml push to wyrd-company/homebrew-tools: add a deploy key with write access to that repository, and save its private key in this repository as the Actions secret HOMEBREW_TAP_DEPLOY_KEY.",
];

const withModel = (answers, model = intentionalModel) => ({
  release_model: model,
  ...answers,
});

describe("release chain template", () => {
  test("renders Intentional's answers into an empty repository", () => {
    const run = applied(withModel(intentionalAnswers));
    assert.deepEqual(run.result.files, [
      { action: "create", path: ".github/intentional/plan.json" },
    ]);
    assert.deepEqual(filesIn(run.target), [
      ".github/intentional/plan.json",
      ".toha.json",
    ]);
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan, intentionalPlan);
  });

  test("records the answers, the Tracked level included, in .toha.json", () => {
    const run = applied(withModel(intentionalAnswers));
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.template, template);
    for (const [id, answer] of Object.entries(intentionalAnswers)) {
      assert.deepEqual(application.answers[id], answer, id);
    }
  });

  test("lists the setup Intentional's answers call for", () => {
    const run = applied(withModel(intentionalAnswers));
    assert.deepEqual(setupList(run.result), intentionalSetup);
  });

  test("reads the release model from the repository", () => {
    const run = applied(intentionalAnswers, { modelFile: true });
    assert.deepEqual(
      run.read(".github/intentional/plan.json"),
      intentionalPlan,
    );
  });

  test("asks for the release model when the repository has none", () => {
    const run = render(intentionalAnswers);
    assert.equal(run.exit, 4);
    assert.equal(run.result.status, "questions");
    assert.deepEqual(run.result.errors, { release_model: ["is required"] });
    assert.deepEqual(filesIn(run.target), []);
  });

  test("takes each target's release unit from the release model", () => {
    const run = render(
      withModel({ ...intentionalAnswers, npm_unit: "intentional-npm" }),
    );
    assert.equal(run.exit, 4);
    assert.deepEqual(Object.keys(run.result.errors), ["npm_unit"]);
    assert.deepEqual(filesIn(run.target), []);
  });

  test("defaults the npm packages to those the release model names", () => {
    const { npm_packages, ...answers } = intentionalAnswers;
    const run = applied(withModel(answers));
    assert.deepEqual(
      run.read(".github/intentional/plan.json").targets.npm.consumer_path
        .packages,
      npm_packages,
    );
  });

  test("asks no release unit question when the model has one unit", () => {
    const model = structuredClone(intentionalModel);
    delete model.release_units["intentional-docs"];
    const {
      github_release_unit,
      crates_io_unit,
      npm_unit,
      homebrew_unit,
      ...answers
    } = intentionalAnswers;
    const run = applied(withModel(answers, model));
    assert.deepEqual(
      run.read(".github/intentional/plan.json"),
      intentionalPlan,
    );
  });

  test("a skipped release unit question supplies its default over a null answer", () => {
    const model = structuredClone(intentionalModel);
    delete model.release_units["intentional-docs"];
    const run = applied(
      withModel(
        {
          ...intentionalAnswers,
          github_release_unit: null,
          crates_io_unit: null,
          npm_unit: null,
          homebrew_unit: null,
        },
        model,
      ),
    );
    assert.deepEqual(
      run.read(".github/intentional/plan.json"),
      intentionalPlan,
    );
  });

  test("an explicit null answer is refused or still renders a valid plan", () => {
    // Toha takes an explicit null as an empty answer and skips the defaults,
    // so every answer the plan needs must be required.
    const refused = [];
    for (const id of [
      ...Object.keys(intentionalAnswers),
      "release_contents_check",
    ]) {
      const run = render(withModel({ ...intentionalAnswers, [id]: null }));
      if (run.exit === 4) {
        assert.deepEqual(run.result.errors, { [id]: ["is required"] }, id);
        assert.deepEqual(filesIn(run.target), [], id);
        refused.push(id);
      } else {
        assert.equal(run.exit, 0, id);
        assertValidPlan(
          run.read(".github/intentional/plan.json"),
          Object.keys(intentionalModel.release_units),
        );
      }
    }
    assert.deepEqual(refused.sort(), [
      "crates_io_packages",
      "crates_io_unit",
      "github_release_unit",
      "homebrew_formula",
      "homebrew_tap",
      "homebrew_unit",
      "level",
      "npm_packages",
      "npm_unit",
      "targets",
    ]);
  });

  test("stops when a package is named more than once", () => {
    for (const [repeat, label] of [
      [
        { npm_packages: ["@example/cli", "@example/cli"] },
        "A package is named more than once for npm. Start the interview again and name each package once.",
      ],
      [
        { crates_io_packages: ["example", "Example"] },
        "A crate is named more than once for crates.io. Start the interview again and name each crate once.",
      ],
    ]) {
      const run = render(withModel({ ...intentionalAnswers, ...repeat }));
      assert.equal(run.result.status, "ended", label);
      assert.equal(run.result.kind, "stop", label);
      assert.equal(run.result.label, label);
      assert.deepEqual(filesIn(run.target), [], label);
    }
    // npm package names differ by case, so these are two packages.
    const run = applied(
      withModel({
        ...intentionalAnswers,
        npm_packages: ["JSONStream", "jsonstream"],
      }),
    );
    assertValidPlan(
      run.read(".github/intentional/plan.json"),
      Object.keys(intentionalModel.release_units),
    );
  });

  test("renders a valid plan for every set of the offered targets", () => {
    const offered = ["github-release", "crates-io", "npm", "homebrew"];
    const answers = {
      crates_io_packages: ["example"],
      npm_packages: ["@example/cli"],
      homebrew_tap: "example/homebrew-tap",
      reaches_users: true,
    };
    for (let mask = 1; mask < 2 ** offered.length; mask += 1) {
      const targets = offered.filter((_, index) => mask & (2 ** index));
      const announce = mask % 2 === 0;
      const run = applied(withModel({ ...answers, targets, announce }));
      const plan = run.read(".github/intentional/plan.json");
      assertValidPlan(plan, Object.keys(intentionalModel.release_units));
      assert.deepEqual(Object.keys(plan.targets), targets, `${targets}`);
      for (const name of targets) {
        assert.equal(plan.targets[name].kind, name);
        assert.equal(
          plan.workflows[`published:${name}`],
          `publish-${name}.yml`,
        );
        assert.equal(plan.workflows[`smoked:${name}`], "smoke.yml");
      }
      assert.equal("announced" in plan.workflows, announce, `${targets}`);
    }
  });

  test("a package index follows the GitHub Release by default", () => {
    const run = applied(
      withModel({
        targets: ["github-release", "homebrew"],
        homebrew_tap: "example/homebrew-tap",
      }),
    );
    const plan = run.read(".github/intentional/plan.json");
    assert.deepEqual(plan.targets.homebrew.follows, ["github-release"]);
    assert.deepEqual(plan.targets.homebrew.consumer_path, {
      repository: "example/homebrew-tap",
      path: "Formula/intentional.rb",
    });
  });

  test("the release pull request route adds its setup", () => {
    const route = applied(
      withModel({ ...intentionalAnswers, requires_pull_requests: true }),
    );
    const stricter = applied(
      withModel({
        ...intentionalAnswers,
        requires_pull_requests: true,
        release_contents_check: true,
      }),
    );
    const actionsItem =
      "- In the repository's settings, under Actions, General, turn on Allow GitHub Actions to create and approve pull requests, so version.yml can open the release pull request.";
    const stricterItem =
      "- In the default branch's rules, require branches to be up to date before they merge, and make the check Release contents required.";
    const [app, ...credentials] = intentionalSetup;
    assert.deepEqual(setupList(route.result), [
      app,
      actionsItem,
      ...credentials,
    ]);
    assert.deepEqual(setupList(stricter.result), [
      app,
      actionsItem,
      stricterItem,
      ...credentials,
    ]);
    for (const run of [route, stricter]) {
      assert.deepEqual(
        run.read(".github/intentional/plan.json"),
        intentionalPlan,
      );
      const [application] = run.read(".toha.json").applications;
      assert.equal(application.answers.requires_pull_requests, true);
    }
  });

  test("suggests a level from what a bad release can reach", () => {
    const suggestion = (reach) => {
      const run = applied(withModel({ ...intentionalAnswers, ...reach }));
      return run.result.messages.find((message) =>
        message.startsWith("Your answers suggest"),
      );
    };
    const none = {
      reaches_users: false,
      reaches_pipelines: false,
      reaches_accounts: false,
    };
    assert.match(suggestion(none), /suggest the Versioned level/);
    assert.match(
      suggestion({ ...none, reaches_users: true }),
      /suggest the Tracked level/,
    );
    assert.match(
      suggestion({ ...none, reaches_users: true, reaches_pipelines: true }),
      /suggest the Proven level/,
    );
    assert.match(
      suggestion({ ...none, reaches_accounts: true }),
      /suggest the Gated level/,
    );
  });

  test("records the level picked over the suggestion", () => {
    // A repository that people sign in through: the interview suggests
    // Gated, and the maintainer picks Tracked.
    const run = applied(
      withModel({ ...intentionalAnswers, reaches_accounts: true }),
    );
    assert.ok(
      run.result.messages.some((message) =>
        message.startsWith("Your answers suggest the Gated level."),
      ),
    );
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.answers.level, "tracked");
    assert.equal(run.read(".github/intentional/plan.json").level, "tracked");
  });

  test("offers only the levels the template renders", () => {
    for (const level of ["versioned", "proven", "gated"]) {
      const run = render(withModel({ ...intentionalAnswers, level }));
      assert.equal(run.exit, 4, level);
      assert.deepEqual(Object.keys(run.result.errors), ["level"], level);
      assert.deepEqual(filesIn(run.target), [], level);
    }
    // When the suggestion is not offered, the level defaults to Tracked.
    const { level, ...answers } = intentionalAnswers;
    const run = applied(withModel({ ...answers, reaches_accounts: true }));
    assert.equal(run.read(".github/intentional/plan.json").level, level);
  });
});
