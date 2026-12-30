import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  applied,
  assertValidPlan,
  filesIn,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
  template,
  templateActions,
} from "./fixtures/release-chain/render.mjs";

// Renders templates/release-chain with Toha, as a maintainer adopting a
// repository would, and checks the plan data it writes against the message
// specification: the plan-data schema and the plan rules of its
// validation-criteria.

const intentionalPlan = {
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
    "github-action-major-tag": {
      kind: "github-action-major-tag",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {},
    },
  },
  environments: [],
  workflows: {
    built: "build.yml",
    "smoked:github-release": "smoke.yml",
    "smoked:crates-io": "smoke.yml",
    "smoked:npm": "smoke.yml",
    "smoked:homebrew": "smoke.yml",
    "smoked:github-action-major-tag": "smoke.yml",
    "published:github-release": "publish-github-release.yml",
    "published:github-action-major-tag": "publish-github-action-major-tag.yml",
    "published:crates-io": "publish-crates-io.yml",
    "published:npm": "publish-npm.yml",
    "published:homebrew": "publish-homebrew.yml",
    announced: "announce.yml",
  },
};

// What the template writes for Intentional's answers.
const intentionalFiles = [
  ".github/actions/intentional-release/branch-refs.sh",
  ".github/actions/intentional-release/builds/check-npm.mjs",
  ".github/actions/intentional-release/builds/collect.sh",
  ".github/actions/intentional-release/builds/extract.sh",
  ".github/actions/intentional-release/builds/version.sh",
  ".github/actions/intentional-release/cut/action.yml",
  ".github/actions/intentional-release/cut/cut.sh",
  ".github/actions/intentional-release/cut/hooks.sh",
  ".github/actions/intentional-release/cut/release-contents.sh",
  ".github/actions/intentional-release/describe/action.yml",
  ".github/actions/intentional-release/describe/describe.sh",
  ".github/actions/intentional-release/download/smoke-crates.sh",
  ".github/actions/intentional-release/download/smoke-homebrew.sh",
  ".github/actions/intentional-release/download/smoke-npm.mjs",
  ".github/actions/intentional-release/download/smoke-npm.sh",
  ".github/actions/intentional-release/install/action.yml",
  ".github/actions/intentional-release/install/check-pin.sh",
  ".github/actions/intentional-release/npm-packages.mjs",
  ".github/actions/intentional-release/publish/cargo-config.sh",
  ".github/actions/intentional-release/publish/crates.sh",
  ".github/actions/intentional-release/publish/download.sh",
  ".github/actions/intentional-release/publish/newer-release.sh",
  ".github/actions/intentional-release/publish/npm.sh",
  ".github/actions/intentional-release/publish/registry-wait.sh",
  ".github/actions/intentional-release/release-targets.jq",
  ".github/actions/intentional-release/release/claim.sh",
  ".github/actions/intentional-release/release/end.sh",
  ".github/actions/intentional-release/release/refs.sh",
  ".github/actions/intentional-release/service.mjs",
  ".github/actions/intentional-release/stage/action.yml",
  ".github/actions/intentional-release/stage/index.mjs",
  ".github/actions/intentional-release/staged/check-draft.sh",
  ".github/actions/intentional-release/staged/check-files.sh",
  ".github/actions/intentional-release/staged/publish-notes.sh",
  ".github/actions/intentional-release/standalone-refs.sh",
  ".github/actions/intentional-release/start/start.sh",
  ".github/actions/intentional-release/windows-imports/action.yml",
  ".github/actions/intentional-release/windows-imports/index.mjs",
  ".github/actions/intentional/action.yml",
  ".github/intentional/plan.json",
  ".github/intentional/renovate.json",
  ".github/workflows/abandon.yml",
  ".github/workflows/announce.yml",
  ".github/workflows/build.yml",
  ".github/workflows/cargo-config.yml",
  ".github/workflows/publish-crates-io.yml",
  ".github/workflows/publish-github-action-major-tag.yml",
  ".github/workflows/publish-github-release.yml",
  ".github/workflows/publish-homebrew.yml",
  ".github/workflows/publish-npm.yml",
  ".github/workflows/rehearse.yml",
  ".github/workflows/release.yml",
  ".github/workflows/smoke.yml",
  ".github/workflows/version.yml",
];

// The Intentional pin and declared version in template.yml, read here so a
// pin or release bump needs no test change.
const intentionalPin = JSON.parse(
  execFileSync(
    "yq",
    ["-o=json", ".data.intentional", join(template, "template.yml")],
    {
      encoding: "utf8",
    },
  ),
);
const templateVersion = JSON.parse(
  execFileSync("yq", ["-o=json", ".version", join(template, "template.yml")], {
    encoding: "utf8",
  }),
);
// The recorded CLI's setup: the line, Renovate's preset, and the Action to
// allow.
const actionAllowSetup = [
  `- .github/actions/intentional/action.yml records the Intentional CLI this chain runs, ${intentionalPin.version} at first. This template runs releases in the compatibility line ${intentionalPin.line} from ${intentionalPin.minimum}; when the file records an older release or another line, move it to such a release in the same pull request as this template, as https://intentional.foo/docs/release/adopt/#the-intentional-cli describes. To let Renovate move it within the line, add "local>OWNER/REPO//.github/intentional/renovate", with this repository's owner and name, to extends in your Renovate configuration. Dependabot is not supported; with Dependabot, move the recorded release by hand, as that page describes.`,
  `- If your organization or repository allows only selected actions, allow ${intentionalPin.repository}@*, whose Action at the recorded commit installs Intentional in every workflow of this chain. An entry for one commit would block each new pin your dependency bot proposes.`,
];

const optionalCargoConfig =
  "- Merge pull requests after the Cargo config check passes. Leave it optional in the default branch's rules so version.yml can push version commits directly.";
const requiredCargoConfig =
  "- Require the Cargo config check in the default branch's rules. It runs the crates.io publisher's guard on pull requests.";

const intentionalSetup = [
  "- Retire any previous release and publication workflows and their unused scripts so they do not run alongside this chain. Migrate workflows that still need to run as release hooks, as the release hooks guide at https://intentional.foo/docs/release/hooks/ describes.",
  "- If you use Renovate, extend .github/intentional/renovate, as https://intentional.foo/docs/release/adopt/#renovate describes, so Renovate leaves alone what the template updates. It keeps Renovate off the Node.js version in the generated workflows.",
  "- Add the action ./.github/actions/build-release, which builds the GitHub Release's files for one build: given the inputs target and output-directory, it writes the files of the build named by target to output-directory. build.yml runs it for each of x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-pc-windows-msvc.",
  "- Have ./.github/actions/build-release take the input rehearsal, false by default. rehearse.yml sets it to true when it builds a commit that has no version tag, so the action must then skip any check that needs one.",
  "- Name the archive for each Windows build to check its .exe files for Visual C++ Redistributable imports before the smoke test. A build with no named archive skips this check.",
  "- Add the action ./.github/actions/smoke-release, which installs and tests the GitHub Release's staged files for one build, given the inputs target, version and files-directory.",
  "- Have ./.github/actions/smoke-release take the input archive-directory: the folder the chain extracted the build's archive into, for each build you named an archive for (x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-pc-windows-msvc), and empty for the others. Test the extracted files there instead of extracting the archive again.",
  "- Have ./.github/actions/smoke-release add the installed files to PATH through GITHUB_PATH. The root Action must default to the files of its own commit's version and use the installed files when their version matches.",
  "- Add the action ./.github/actions/homebrew-formula, which writes the Homebrew formula: given the inputs release, version, files-directory and output, release is the staging GitHub Release tag (for example package@1.2.3) and version is the release unit's bare version (for example 1.2.3). Use release in archive download URLs and version for the formula version; write the formula to output using the files in files-directory.",
  ...actionAllowSetup,
  "- Reserve intentional-release/ for the release chain. In your branch protection rules and rulesets, allow GitHub Actions to create, force-push and delete intentional-release/in-flight. A rule blocking creation of intentional-release/in-flight also refuses the release tags pushed with it.",
  "- Set the repository's artifact and log retention to at least 30 days so you can re-run failed release jobs.",
  "- On crates.io, add a trusted publisher for this repository and the workflow release.yml to each crate: intentional-core, intentional-cli. crates.io trusts the workflow that calls publish-crates-io.yml.",
  optionalCargoConfig,
  "- Keep .cargo/config.toml and .cargo/config out of the repository's root. publish-crates-io.yml runs Cargo there with the crates.io token and refuses to publish when the tagged commit has either, because a Cargo config can choose a credential provider, proxy or registry that receives the token.",
  "- For each brand-new npm package, complete the one-time first-publish bootstrap before adding its Trusted Publisher. See https://intentional.foo/docs/release/adopt/#first-publish-bootstrap-for-npm.",
  "- On npmjs.com, add a trusted publisher for this repository and the workflow release.yml to each package, and let it publish with npm publish: @wyrd-company/intentional. npm trusts the workflow that calls publish-npm.yml. Add it shortly before this package's first release: npm expires a trusted publisher that no publish has used within two days of its creation. If it expires first, delete it and create it again, then re-run the failed jobs of the release's run within two days.",
  "- If you publish an npm launcher, list its platform packages at the exact release version in optionalDependencies. Set one os and one cpu in each platform package, and provide a smoke runner for each platform you want to test. The chain installs the launcher through a local registry with npm and pnpm.",
  "- Have each npm installer honour INTENTIONAL_RELEASE_FILES, the directory holding this release's staged files. smoke.yml sets it before installing the packed package. Resolve a relative path from the directory where npm was invoked (npm exposes it as INIT_CWD), not the package directory. When it is unset, the installer uses its normal download path.",
  "- Let publish-homebrew.yml push to wyrd-company/homebrew-tools: the step needs an SSH key with write access to that repository, saved as the Actions secret FORMULAE_PUBLISH_KEY. It can be an organization secret shared by every product that publishes to the tap.",
  "- Add the action ./.github/actions/announce-release. It takes release (the release's tag), release-url (the public GitHub Release URL), and notes (the Markdown release notes). The dispatch tag in release can name a different release unit from the GitHub Release unit that supplies release-url and notes. If the action needs a credential, set the Actions secret INTENTIONAL_ANNOUNCEMENT_SECRET. The action receives it as an environment variable of that name. If the destination needs several values, store them together in that secret, for example as JSON.",
];

const withModel = (answers, model = intentionalModel) => ({
  release_model: model,
  ...answers,
});

describe("release chain template", () => {
  test("renders Intentional's answers into an empty repository", () => {
    const run = applied(withModel(intentionalAnswers));
    assert.deepEqual(
      run.result.files.map(({ action, path }) => `${action} ${path}`).sort(),
      intentionalFiles.map((path) => `create ${path}`),
    );
    assert.deepEqual(filesIn(run.target), [...intentionalFiles, ".toha.json"]);
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan, intentionalPlan);

    // assertValidPlan retains render-specific invariants beyond the approval schema.
    const units = Object.keys(intentionalModel.release_units);
    const badRegistry = structuredClone(plan);
    badRegistry.targets.npm.consumer_path.registry = "not-a-url";
    assert.throws(() => assertValidPlan(badRegistry, units), /registry URL/);

    const badFormulaAbs = structuredClone(plan);
    badFormulaAbs.targets.homebrew.consumer_path.path =
      "/Formula/intentional.rb";
    assert.throws(() => assertValidPlan(badFormulaAbs, units), /formula path/);

    const badFormulaTraversal = structuredClone(plan);
    badFormulaTraversal.targets.homebrew.consumer_path.path =
      "Formula/../intentional.rb";
    assert.throws(
      () => assertValidPlan(badFormulaTraversal, units),
      /formula path/,
    );

    // The approval schema checks the wire type before render-specific rules.
    const badEnvs = structuredClone(plan);
    badEnvs.environments = null;
    assert.throws(
      () => assertValidPlan(badEnvs, units),
      /data\/environments must be array/,
    );
  });

  test("records the answers and declared template version in .toha.json", () => {
    const run = applied(withModel(intentionalAnswers));
    const record = run.read(".toha.json");
    assert.equal(
      record.$schema,
      "https://wyrd.foo/toha/schemas/applied-record/2",
    );
    const [application] = record.applications;
    assert.equal(application.template, template);
    assert.equal(application.template_version, templateVersion);
    assert.equal(application.answers.keep_staged_files, false);
    for (const [id, answer] of Object.entries(intentionalAnswers)) {
      assert.deepEqual(application.answers[id], answer, id);
    }
  });

  test("upgrades .toha.json, drops the old npm stand-in answer and refuses downgrades", () => {
    const gitHome = mkdtempSync(join(scratch, "git-home-"));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig"),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    writeFileSync(
      gitEnv.GIT_CONFIG_GLOBAL,
      "[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
    );
    const git = (repo, ...args) =>
      execFileSync("git", ["-C", repo, ...args], {
        env: gitEnv,
        encoding: "utf8",
      });

    // Toha updates from a template's recorded Git revision, so host the
    // template copy in a local Git repository. Start from an unversioned
    // application (line 1, as Toha 0.5.1 wrote), then advance to 0.2.0,
    // upgrade to 0.3.0, and verify that downgrading back to 0.2.0 fails.
    const copy = mkdtempSync(join(scratch, "template-version-"));
    cpSync(template, copy, { recursive: true });
    const manifest = join(copy, "template.yml");
    const current = readFileSync(manifest, "utf8");
    writeFileSync(
      manifest,
      current
        .replace(
          "      - id: npm_from_release",
          `      - id: npm_stand_in
        type: confirm
        prompt: Smoke test through a stand-in registry?
        default: false
      - id: npm_from_release`,
        )
        .replace(
          "    default: \"{{ 'cloudflare-worker' if toha_previous.exists and 'cloudflare_worker' in toha_previous.answers and toha_previous.answers.cloudflare_worker == true else 'none' }}\"",
          "    default: none",
        ),
    );
    execFileSync("yq", ["-i", "del(.version)", manifest], { encoding: "utf8" });
    git(copy, "init", "--quiet");
    git(copy, "add", "-A");
    git(copy, "commit", "-qm", "unversioned");
    const source = `file://${copy}`;

    const first = applied(
      withModel({ ...intentionalAnswers, npm_stand_in: true }),
      {
        templateCopy: source,
      },
    );
    assert.equal(
      first.read(".toha.json").applications[0].answers.npm_stand_in,
      true,
    );
    assert.equal(
      first.read(".toha.json").$schema,
      "https://wyrd.foo/toha/schemas/applied-record/1",
    );
    assert.equal(
      Object.hasOwn(
        first.read(".toha.json").applications[0],
        "template_version",
      ),
      false,
    );
    const firstPlan = first.read(".github/intentional/plan.json");
    git(first.target, "add", "-A");
    git(first.target, "commit", "-qm", "adopt unversioned");

    // Drop the old question and version the template, then update the target.
    writeFileSync(manifest, current);
    execFileSync("yq", ["-i", '.version = "0.2.0"', manifest], {
      encoding: "utf8",
    });
    git(copy, "commit", "-qam", "declare 0.2.0");
    const adoptedVersion = applied(withModel(intentionalAnswers), {
      templateCopy: source,
      target: first.target,
      root: first.root,
      update: true,
    });
    const adoptedRecord = adoptedVersion.read(".toha.json");
    assert.equal(
      Object.hasOwn(adoptedRecord.applications[0].answers, "npm_stand_in"),
      false,
    );
    assert.deepEqual(
      adoptedVersion.read(".github/intentional/plan.json"),
      firstPlan,
    );
    assert.equal(
      adoptedRecord.$schema,
      "https://wyrd.foo/toha/schemas/applied-record/2",
    );
    assert.equal(adoptedRecord.applications[0].template_version, "0.2.0");
    git(first.target, "add", "-A");
    git(first.target, "commit", "-qm", "update to 0.2.0");

    // Upgrading to a higher version succeeds and advances template_version.
    execFileSync("yq", ["-i", '.version = "0.3.0"', manifest], {
      encoding: "utf8",
    });
    git(copy, "commit", "-qam", "release 0.3.0");
    const upgraded = applied(withModel(intentionalAnswers), {
      templateCopy: source,
      target: first.target,
      root: first.root,
      update: true,
    });
    assert.equal(
      upgraded.read(".toha.json").applications[0].template_version,
      "0.3.0",
    );
    git(first.target, "add", "-A");
    git(first.target, "commit", "-qm", "update to 0.3.0");

    // Attempting to update back to a lower version is refused as a downgrade.
    execFileSync("yq", ["-i", '.version = "0.2.0"', manifest], {
      encoding: "utf8",
    });
    git(copy, "commit", "-qam", "downgrade to 0.2.0");
    const downgraded = render(withModel(intentionalAnswers), {
      templateCopy: source,
      target: first.target,
      root: first.root,
      update: true,
    });
    assert.notEqual(downgraded.exit, 0);
    assert.equal(downgraded.result.status, "error");
    assert.match(downgraded.result.message, /downgrade|0\.3\.0.*0\.2\.0/i);
    assert.equal(
      downgraded.read(".toha.json").applications[0].template_version,
      "0.3.0",
    );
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

  test("tells an adopter to run intentional model when the repository has no release model", () => {
    const question = JSON.parse(
      execFileSync(
        "yq",
        [
          "-o=json",
          '.interview[] | select(.id == "release_model")',
          join(template, "template.yml"),
        ],
        { encoding: "utf8" },
      ),
    );
    assert.match(
      question.description,
      /run intentional model, commit \.intentional\/release-model\.json and \.gitattributes/,
    );
    assert.match(question.description, /release-model-stale/);
  });

  test("warns against requiring rehearsal checks when version commits push directly to the default branch", () => {
    const question = JSON.parse(
      execFileSync(
        "yq",
        [
          "-o=json",
          '.interview[] | select(.group == "github_release") | .nodes[] | select(.id == "github_release_rehearsal_paths")',
          join(template, "template.yml"),
        ],
        { encoding: "utf8" },
      ),
    );
    assert.match(
      question.description,
      /require the rehearsal's checks only when every pull request is rehearsed and the default branch takes version commits through the release pull request/,
    );
    assert.match(
      question.description,
      /commits versions directly to the default branch, do not require any check in that branch's rules, because GitHub would refuse the version commit/,
    );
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

  test("renders the same workflows and plan with npm options omitted, empty or null", () => {
    const answers = withModel({
      ...intentionalAnswers,
      approval: true,
      approval_path: "service",
    });
    const defaults = applied(answers);
    assert.match(
      defaults.text(".github/workflows/build.yml"),
      /name: Pack the npm packages/,
    );
    for (const empty of ["", null]) {
      const run = applied({
        ...answers,
        npm_build_recipe: empty,
        npm_node_version: empty,
      });
      for (const path of filesIn(defaults.target).filter((path) =>
        path.startsWith(".github/"),
      )) {
        assert.equal(run.text(path), defaults.text(path), path);
      }
    }
  });

  test("accepts an npm recipe and a Node.js selector independently", () => {
    const answers = withModel(intentionalAnswers);
    const defaults = applied(answers);
    const recipe = "example-org/builds/npm@v1";
    const custom = applied({ ...answers, npm_build_recipe: recipe });
    const build = custom.text(".github/workflows/build.yml");
    assert.ok(build.includes('uses: "example-org/builds/npm@v1"'));
    assert.doesNotMatch(build, /name: Pack the npm packages/);
    assert.equal(
      custom.text(".github/workflows/publish-npm.yml"),
      defaults.text(".github/workflows/publish-npm.yml"),
    );
    assert.ok(
      setupList(custom.result).some((line) =>
        line.startsWith(
          "- Set up example-org/builds/npm@v1 with the version and output-directory inputs.",
        ),
      ),
    );
    for (const version of ["26", "26.x", "26.14.0", "lts/*"]) {
      const nodeOnly = applied({ ...answers, npm_node_version: version });
      const build = nodeOnly.text(".github/workflows/build.yml");
      assert.match(build, /name: Pack the npm packages/);
      assert.ok(build.includes(`node-version: ${JSON.stringify(version)}`));
    }
  });

  test("refuses invalid npm recipe references and Node.js selectors", () => {
    const cases = {
      npm_build_recipe: ["./../build", "example-org/builds/npm"],
      npm_node_version: ["26..14", "lts/", `26 \${{ env.NODE_VERSION }}`],
    };
    for (const [id, values] of Object.entries(cases)) {
      for (const value of values) {
        const run = render(withModel({ ...intentionalAnswers, [id]: value }));
        assert.equal(run.exit, 4, value);
        assert.match(run.result.errors[id][0], /^must match /, value);
        assert.deepEqual(filesIn(run.target), [], value);
      }
    }
  });

  describe("a release model without an npm projection", () => {
    const withoutNpm = structuredClone(intentionalModel);
    for (const unit of Object.values(withoutNpm.release_units)) {
      unit.projections = unit.projections.filter(
        ({ adapter }) => adapter !== "npm",
      );
    }
    const { npm_unit, npm_packages, npm_from_release, ...rest } =
      intentionalAnswers;
    const answers = {
      ...rest,
      targets: ["github-release", "crates-io", "homebrew"],
    };

    test("applies when npm is not a target", () => {
      const run = applied(withModel(answers, withoutNpm));
      const plan = run.read(".github/intentional/plan.json");
      assertValidPlan(plan, Object.keys(withoutNpm.release_units));
      assert.deepEqual(Object.keys(plan.targets), answers.targets);
      assert.equal(
        filesIn(run.target).includes(".github/workflows/publish-npm.yml"),
        false,
      );
    });

    test("takes the npm packages from the answers when npm is a target", () => {
      const run = applied(
        withModel(
          {
            ...answers,
            targets: [...answers.targets, "npm"],
            npm_unit,
            npm_packages: ["@example/cli"],
          },
          withoutNpm,
        ),
      );
      assert.deepEqual(
        run.read(".github/intentional/plan.json").targets.npm.consumer_path
          .packages,
        ["@example/cli"],
      );
    });

    test("stops when npm is a target and no package is named", () => {
      const run = render(
        withModel(
          { ...answers, targets: [...answers.targets, "npm"], npm_unit },
          withoutNpm,
        ),
      );
      assert.equal(run.result.status, "ended");
      assert.equal(run.result.kind, "stop");
      assert.match(run.result.label, /^No package is named for npm\./);
      assert.deepEqual(filesIn(run.target), []);
    });
  });

  test("asks no release unit question when the model has one unit", () => {
    const model = structuredClone(intentionalModel);
    delete model.release_units["intentional-docs"];
    const {
      github_release_unit,
      crates_io_unit,
      npm_unit,
      homebrew_unit,
      github_action_unit,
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
          github_action_unit: null,
          // Toha asks the questions after a yes or no answer that is missing
          // in a later stage, where it refuses a null for one it skips.
          homebrew_pull_request: false,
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
      } else if (run.result.kind === "stop") {
        // An empty list of npm packages, which the stop on no package names.
        assert.equal(id, "npm_packages");
        assert.match(run.result.label, /^No package is named for npm\./);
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
      "announce_recipe",
      "ci_workflow",
      "crates_io_packages",
      "crates_io_unit",
      "github_action_unit",
      "github_release_builds",
      "github_release_recipe",
      "github_release_smoke_recipe",
      "github_release_unit",
      "homebrew_formula",
      "homebrew_formula_recipe",
      "homebrew_tap",
      "homebrew_unit",
      "npm_packages",
      "npm_unit",
    ]);
  });

  test("stops when a package or build is named more than once", () => {
    for (const [repeat, label] of [
      [
        { npm_packages: ["@example/cli", "@example/cli"] },
        "A package is named more than once for npm. Start the interview again and name each package once.",
      ],
      [
        {
          github_release_archives: [],
          github_release_builds: [
            "linux ubuntu-latest",
            "linux ubuntu-24.04-arm",
          ],
        },
        "A build is named more than once for the GitHub Release. Start the interview again and name each build once.",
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

  test("stops when a selected npm package belongs to two release units", () => {
    const model = structuredClone(intentionalModel);
    const projection = model.release_units.intentional.projections.find(
      ({ adapter }) => adapter === "npm",
    );
    model.release_units["intentional-docs"].projections.push({
      ...projection,
      workspace_file: "docs/user/package.json",
    });
    const run = render({
      release_model: model,
      targets: ["npm"],
      npm_packages: [projection.native_identity],
    });
    assert.equal(run.result.kind, "stop");
    assert.match(
      run.result.label,
      /assigns an npm package you selected to more than one release unit/,
    );
    assert.deepEqual(filesIn(run.target), []);
  });

  test("renders the standalone chain for every set of the offered targets", () => {
    const offered = [
      "github-release",
      "crates-io",
      "npm",
      "homebrew",
      "github-action-major-tag",
      "ghcr",
      "devcontainer-feature",
    ];
    const answers = {
      github_release_archives: [],
      github_release_builds: ["linux ubuntu-latest"],
      crates_io_packages: ["example"],
      npm_packages: ["@example/cli"],
      homebrew_tap: "example/homebrew-tap",
      ghcr_image: "example/app",
      devcontainer_feature_namespace: "example/app-features",
      devcontainer_feature_id: "app",
    };
    for (let mask = 0; mask < 2 ** offered.length; mask += 1) {
      const targets = offered.filter((_, index) => mask & (2 ** index));
      const announce = mask % 2 === 0;
      const run = applied(withModel({ ...answers, targets, announce }));
      const plan = run.read(".github/intentional/plan.json");
      assertValidPlan(plan, Object.keys(intentionalModel.release_units));
      assert.equal(plan.workflows.built, "build.yml", `${targets}`);
      const [application] = run.read(".toha.json").applications;
      assert.equal(Object.hasOwn(application.answers, "level"), false);
      assert.deepEqual(Object.keys(plan.targets), targets, `${targets}`);
      const workflowFiles = filesIn(run.target);
      assert.equal(
        workflowFiles.includes(".github/workflows/smoke.yml"),
        targets.length > 0,
        `${targets}`,
      );
      assert.equal(
        workflowFiles.some((path) => /^\.github\/workflows\/run-/.test(path)),
        false,
        `${targets}`,
      );
      for (const name of offered) {
        assert.equal(
          workflowFiles.includes(`.github/workflows/publish-${name}.yml`),
          targets.includes(name),
        );
      }
      assert.equal(
        workflowFiles.includes(".github/workflows/cargo-config.yml"),
        targets.includes("crates-io"),
      );
      // The scripts only the registries use come with their targets.
      const registryScripts = {
        "builds/npm-directory.sh": false,
        "builds/stage-devcontainer-feature.sh": targets.includes(
          "devcontainer-feature",
        ),
        "builds/stage-image.sh": targets.includes("ghcr"),
        "download/smoke-npm.sh": targets.includes("npm"),
        "publish/devcontainer-feature.sh": targets.includes(
          "devcontainer-feature",
        ),
        "publish/ghcr.sh": targets.includes("ghcr"),
        "publish/newer-release.sh":
          targets.includes("homebrew") ||
          targets.includes("github-action-major-tag") ||
          targets.includes("ghcr") ||
          targets.includes("devcontainer-feature"),
        "publish/npm.sh": targets.includes("npm"),
        "download/smoke-crates.sh": targets.includes("crates-io"),
        "publish/crates.sh": targets.includes("crates-io"),
        "publish/cargo-config.sh": targets.includes("crates-io"),
        "publish/registry-wait.sh":
          targets.includes("npm") || targets.includes("crates-io"),
      };
      for (const [script, rendered] of Object.entries(registryScripts)) {
        assert.equal(
          workflowFiles.includes(
            `.github/actions/intentional-release/${script}`,
          ),
          rendered,
          `${targets}: ${script}`,
        );
      }
      for (const name of targets) {
        assert.equal(plan.targets[name].kind, name);
        assert.equal(
          plan.workflows[`published:${name}`],
          `publish-${name}.yml`,
        );
        assert.equal(plan.workflows[`smoked:${name}`], "smoke.yml");
      }
      assert.equal("announced" in plan.workflows, announce, `${targets}`);
      assert.equal(
        workflowFiles.includes(".github/workflows/announce.yml"),
        announce,
      );
    }
  });

  test("applies with no publish targets for tag-only, hook-driven or approval-gated repositories", () => {
    const repoModel = JSON.parse(
      readFileSync(
        new URL("../.intentional/release-model.json", import.meta.url),
        "utf8",
      ),
    );
    const repoUnits = Object.keys(repoModel.release_units);
    // Omitted targets defaults to [] and skips all target-specific questions.
    const tagOnly = applied(
      withModel(
        {
          announce: false,
          ci_workflow: "Check",
          requires_pull_requests: true,
        },
        repoModel,
      ),
    );
    const plan = tagOnly.read(".github/intentional/plan.json");
    assertValidPlan(plan, repoUnits);
    assert.deepEqual(plan, {
      targets: {},
      environments: [],
      workflows: { built: "build.yml" },
    });
    const rendered = filesIn(tagOnly.target);
    assert.equal(rendered.includes(".github/workflows/smoke.yml"), false);
    assert.equal(
      rendered.some((path) => path.startsWith(".github/workflows/publish-")),
      false,
    );
    assert.equal(rendered.includes(".github/workflows/rehearse.yml"), false);
    assert.equal(rendered.includes(".github/workflows/announce.yml"), false);
    assert.deepEqual(
      tagOnly.read(".toha.json").applications[0].answers.targets,
      [],
    );

    // With release hooks and approval enabled, no publish target is required.
    for (const approval_path of ["github-environment", "service"]) {
      const withHook = applied(
        withModel(
          {
            targets: [],
            announce: false,
            hooks: ["deploy deploy.yml service"],
            ci_workflow: "Check",
            requires_pull_requests: true,
            approval: true,
            approval_path,
          },
          repoModel,
        ),
      );
      const hookPlan = withHook.read(".github/intentional/plan.json");
      assertValidPlan(hookPlan, repoUnits);
      assert.deepEqual(hookPlan, {
        targets: {},
        hooks: { deploy: { release_unit: "service", follows: [] } },
        environments: [],
        workflows: { built: "build.yml", "ran:deploy": "deploy.yml" },
      });
      assert.equal(
        filesIn(withHook.target).includes(".github/workflows/promote.yml"),
        approval_path === "service",
      );
    }

    // A hook that follows a publish target is still refused when no targets are chosen.
    const badHook = render(
      withModel(
        {
          targets: [],
          announce: false,
          hooks: ["deploy deploy.yml service follows=github-release"],
          ci_workflow: "Check",
        },
        repoModel,
      ),
    );
    assert.equal(badHook.result.status, "ended");
    assert.equal(badHook.result.kind, "stop");
    assert.match(badHook.result.label, /does not release to/);
  });

  test("renders the standalone plan and setup for a GitHub Release and Homebrew", () => {
    const answers = withModel({
      targets: ["github-release", "homebrew"],
      github_release_archives: [],
      github_release_builds: ["linux ubuntu-latest"],
      homebrew_tap: "example/homebrew-tap",
      announce: true,
      hooks: [
        "docs publish-docs.yml intentional-docs follows=homebrew tag-input=ref",
        "notes release-notes.yml intentional",
      ],
    });
    for (const requires_pull_requests of [false, true]) {
      const run = applied({
        ...answers,
        requires_pull_requests,
        release_contents_check: requires_pull_requests,
      });
      assert.deepEqual(run.read(".github/intentional/plan.json"), {
        targets: {
          "github-release": {
            kind: "github-release",
            release_unit: "intentional",
            follows: [],
            consumer_path: {},
          },
          homebrew: {
            kind: "homebrew",
            release_unit: "intentional",
            follows: ["github-release"],
            consumer_path: {
              repository: "example/homebrew-tap",
              path: "Formula/intentional.rb",
            },
          },
        },
        hooks: {
          docs: {
            release_unit: "intentional-docs",
            follows: ["homebrew"],
            tag_input: "ref",
          },
          notes: { release_unit: "intentional", follows: [] },
        },
        environments: [],
        workflows: {
          built: "build.yml",
          "smoked:github-release": "smoke.yml",
          "smoked:homebrew": "smoke.yml",
          "published:github-release": "publish-github-release.yml",
          "published:homebrew": "publish-homebrew.yml",
          "ran:docs": "publish-docs.yml",
          "ran:notes": "release-notes.yml",
          announced: "announce.yml",
        },
      });

      const [application] = run.read(".toha.json").applications;
      for (const key of [
        "reaches_users",
        "reaches_pipelines",
        "reaches_accounts",
        "level",
      ]) {
        assert.equal(Object.hasOwn(application.answers, key), false, key);
      }
      assert.doesNotMatch(
        run.result.messages.join("\n"),
        /accountability ladder|answers suggest/,
      );

      const paths = filesIn(run.target);
      assert.deepEqual(
        paths.filter((path) => path.startsWith(".github/workflows/")),
        [
          ".github/workflows/abandon.yml",
          ".github/workflows/announce.yml",
          ".github/workflows/build.yml",
          ".github/workflows/publish-github-release.yml",
          ".github/workflows/publish-homebrew.yml",
          ".github/workflows/rehearse.yml",
          ...(requires_pull_requests
            ? [".github/workflows/release-contents.yml"]
            : []),
          ".github/workflows/release.yml",
          ".github/workflows/smoke.yml",
          ".github/workflows/version.yml",
        ],
      );
      assert.equal(
        paths.some((path) =>
          /\/intentional-release\/(?:report|verify)\//.test(path),
        ),
        false,
      );
      // The stage action's helpers, which call no service.
      assert.equal(
        run.text(".github/actions/intentional-release/service.mjs"),
        readFileSync(join(templateActions, "service.mjs"), "utf8"),
      );

      const setup = setupList(run.result).join("\n");
      const exemptions = setupList(run.result).find((line) =>
        line.includes("branch protection rules and rulesets"),
      );
      assert.ok(exemptions);
      assert.match(exemptions, /intentional-release\/in-flight/);
      assert.equal(
        exemptions.includes("intentional-release/next"),
        requires_pull_requests,
      );
      assert.equal(
        exemptions.includes("intentional-release/candidate"),
        requires_pull_requests,
      );
      assert.match(setup, /artifact and log retention to at least 30 days/);
      assert.match(
        setup,
        /Declare ref as an optional string input and read it for the tag of intentional-docs/,
      );
      assert.match(setup, /release\.yml calls it in a workflow_dispatch run/);
      assert.doesNotMatch(
        setup,
        /GitHub App|intentional-release\/\*|intentional-release\/anchor|run-docs\.yml/,
      );
    }
  });

  test("a package index follows the GitHub Release by default", () => {
    const run = applied(
      withModel({
        targets: ["github-release", "homebrew"],
        github_release_archives: [],
        github_release_builds: ["linux ubuntu-latest"],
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

  test("an Action that installs release files requires a GitHub Release from its own unit", () => {
    for (const [overrides, message] of [
      [
        { targets: ["github-action-major-tag"] },
        /Select the github-release target/,
      ],
      [
        { github_action_unit: "intentional-docs" },
        /The Action's unit intentional-docs and the GitHub Release's unit intentional must be the same/,
      ],
      [
        {
          targets: ["github-release", "github-action-major-tag"],
          github_release_archives: [],
          github_release_builds: ["mac-arm macos-15"],
        },
        /Configure a Linux smoke runner/,
      ],
      [
        { github_action_smoke_inputs: ["command=check", "COMMAND=plan"] },
        /A smoke test input is named more than once/,
      ],
    ]) {
      const run = render(withModel({ ...intentionalAnswers, ...overrides }));
      assert.equal(run.result.kind, "stop");
      assert.match(
        [...(run.result.messages ?? []), run.result.label].join("\n"),
        message,
      );
      assert.deepEqual(filesIn(run.target), []);
    }
  });

  test("refuses Action smoke input values that cannot be rendered as YAML strings", () => {
    for (const codePoint of [
      0x00, 0x1f, 0x7f, 0x85, 0x86, 0x9f, 0x2028, 0x2029, 0xfffe, 0xffff,
    ]) {
      const run = render(
        withModel({
          ...intentionalAnswers,
          github_action_smoke_inputs: [
            `command=a${String.fromCodePoint(codePoint)}b`,
          ],
        }),
      );
      const label = `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
      assert.equal(run.exit, 4, label);
      assert.ok(run.result.errors.github_action_smoke_inputs, label);
      assert.deepEqual(filesIn(run.target), [], label);
    }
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
      "- In the repository's settings, under Actions, General, turn on Allow GitHub Actions to create and approve pull requests, so version.yml can open the release pull request. In an organization, the organization's setting of the same name, under its settings, Actions, General, must allow it first: while the organization turns it off, the repository cannot turn it on, and version.yml cannot open the release pull request.";
    const stricterItem =
      "- In the default branch's rules, require branches to be up to date before they merge, and make the check Release contents required.";
    const queueItem = (inPlace) =>
      `- If a merge queue merges pull requests into the default branch, leave the release pull request out of it, as https://intentional.foo/docs/release/merge-queues/ describes: version.yml rebuilds intentional-release/next on each push, and a person merges it. With Mergify, add head != intentional-release/next to queue_conditions, auto_merge_conditions and any other rule that merges or updates pull requests${inPlace}. With GitHub's merge queue, let the people who release bypass the ruleset that requires the queue, so they can merge the release pull request directly.`;
    const branchesItem =
      "- Reserve intentional-release/ for the release chain. In your branch protection rules and rulesets, allow GitHub Actions to create, force-push and delete intentional-release/in-flight, intentional-release/next and intentional-release/candidate. A rule blocking creation of intentional-release/in-flight also refuses the release tags pushed with it.";
    const candidateItem =
      "- You can delete intentional-release/candidate once no release pull request is open and the latest release on the default branch is tagged.";
    const [
      retire,
      renovate,
      build,
      rehearsal,
      windowsArchive,
      smoke,
      archive,
      action,
      formula,
      ...rest
    ] = intentionalSetup;
    const [, retention, ...credentials] = rest.slice(actionAllowSetup.length);
    const head = [
      retire,
      renovate,
      build,
      rehearsal,
      windowsArchive,
      smoke,
      archive,
      action,
      formula,
      ...actionAllowSetup,
      actionsItem,
    ];
    const tail = [
      branchesItem,
      candidateItem,
      retention,
      ...credentials.map((item) =>
        item === optionalCargoConfig ? requiredCargoConfig : item,
      ),
    ];
    assert.deepEqual(setupList(route.result), [
      ...head,
      queueItem(""),
      ...tail,
    ]);
    assert.deepEqual(setupList(stricter.result), [
      ...head,
      stricterItem,
      queueItem(
        ", and set max_parallel_checks and batch_size to 1 so it checks pull requests in place, because the default branch requires them to be up to date",
      ),
      ...tail,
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
});

// Intentional's docs workflow as two release hooks, as the release hooks
// design's migration gives them.
const intentionalHooks = [
  "docs publish-docs.yml intentional-docs follows=github-release",
  "product-page publish-docs.yml intentional follows=github-release permissions=contents:read,pages:write secrets=WYRD_TOOLS_DOCS_PUBLISHER_APP_ID,WYRD_TOOLS_DOCS_PUBLISHER_PRIVATE_KEY",
];

describe("release hooks in the interview", () => {
  test("render each hook into the plan, with its ran step and its workflow", () => {
    const run = applied(
      withModel({ ...intentionalAnswers, hooks: intentionalHooks }),
    );
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.hooks, {
      docs: { release_unit: "intentional-docs", follows: ["github-release"] },
      "product-page": {
        release_unit: "intentional",
        follows: ["github-release"],
      },
    });
    assert.equal(plan.workflows["ran:docs"], "publish-docs.yml");
    assert.equal(plan.workflows["ran:product-page"], "publish-docs.yml");
    assert.deepEqual(
      filesIn(run.target).filter((path) => path.includes("/run-")),
      [],
    );
  });

  test("a hook that follows no target follows nothing", () => {
    const run = applied(
      withModel({
        ...intentionalAnswers,
        hooks: ["notes release-notes.yml intentional"],
      }),
    );
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.hooks, {
      notes: { release_unit: "intentional", follows: [] },
    });
  });

  test("render no hooks when the answers name none", () => {
    const run = applied(withModel(intentionalAnswers));
    const plan = run.read(".github/intentional/plan.json");
    assert.equal("hooks" in plan, false);
    assert.equal(
      Object.keys(plan.workflows).some((step) => step.startsWith("ran:")),
      false,
    );
  });

  test("list each hook's changes in the setup", () => {
    const run = applied(
      withModel({ ...intentionalAnswers, hooks: intentionalHooks }),
    );
    const hooks = setupList(run.result).filter((line) =>
      line.startsWith("- Add workflow_call to .github/workflows/"),
    );
    assert.deepEqual(hooks, [
      "- Add workflow_call to .github/workflows/publish-docs.yml with no required inputs. Remove triggers for tag pushes, tag creation and GitHub Releases. Make its event checks and payload reads work when release.yml calls it in a workflow_dispatch run. Use github.ref_name for the run's dispatch tag and github.sha for the release commit. The call grants contents:read.",
      "- Add workflow_call to .github/workflows/publish-docs.yml with no required inputs. Remove triggers for tag pushes, tag creation and GitHub Releases. Make its event checks and payload reads work when release.yml calls it in a workflow_dispatch run. Use github.ref_name for the run's dispatch tag and github.sha for the release commit. The call grants contents:read, pages:write. Declare WYRD_TOOLS_DOCS_PUBLISHER_APP_ID, WYRD_TOOLS_DOCS_PUBLISHER_PRIVATE_KEY under workflow_call.secrets so release.yml can pass them by name.",
    ]);
  });

  test("refuse a hook line it cannot read", () => {
    for (const line of [
      "docs publish-docs.yml",
      "Docs publish-docs.yml intentional-docs",
      "docs publish-docs intentional-docs",
      "docs publish-docs.yml intentional-docs follows=",
      "docs publish-docs.yml intentional-docs permissions=contents:admin",
      "docs publish-docs.yml intentional-docs permissions=root:write",
      "docs publish-docs.yml intentional-docs permissions=id-token:read",
      "docs publish-docs.yml intentional-docs permissions=models:write",
      "docs publish-docs.yml intentional-docs permissions=contents:read follows=github-release",
      "docs publish-docs.yml intentional-docs secrets=",
      "docs publish-docs.yml intentional-docs secrets=1KEY",
      "docs publish-docs.yml intentional-docs secrets=DOCS-KEY",
      "docs publish-docs.yml intentional-docs secrets=DOCS_KEY,",
      "docs publish-docs.yml intentional-docs secrets=DOCS_KEY permissions=contents:read",
      "docs publish-docs.yml intentional-docs secrets=DOCS_KEY follows=github-release",
    ]) {
      const run = render(withModel({ ...intentionalAnswers, hooks: [line] }));
      assert.notEqual(run.exit, 0, line);
      assert.notEqual(run.result.status, "applied", line);
      assert.deepEqual(filesIn(run.target), [], line);
    }
  });

  test("stop on a hook it cannot render", () => {
    const stops = [
      [
        [
          "docs publish-docs.yml intentional-docs",
          "docs other.yml intentional",
        ],
        /named more than once/,
      ],
      [
        ["docs publish-docs.yml no-such-unit"],
        /release unit the release model/,
      ],
      [
        ["docs publish-docs.yml intentional-docs follows=pypi"],
        /publish target this repository does not release to/,
      ],
      [["docs version.yml intentional-docs"], /a workflow the template writes/],
      [["docs promote.yml intentional-docs"], /a workflow the template writes/],
      [["docs build.yml intentional-docs"], /a workflow the template writes/],
      [
        [
          "docs publish-docs.yml intentional-docs",
          "page publish-github-action-major-tag.yml intentional",
        ],
        /a workflow the template writes/,
      ],
      [
        [
          "docs publish-docs.yml intentional-docs follows=github-release,github-release",
        ],
        /names a publish target in follows= more than once/,
      ],
      [
        [
          "docs publish-docs.yml intentional-docs",
          "page publish-docs.yml intentional follows=npm,github-release,npm",
        ],
        /names a publish target in follows= more than once/,
      ],
      [
        [
          "docs publish-docs.yml intentional-docs permissions=contents:read,contents:write",
        ],
        /names a permission scope in permissions= more than once/,
      ],
      [
        ["docs publish-docs.yml intentional-docs secrets=DOCS_KEY,docs_key"],
        /names a secret in secrets= more than once/,
      ],
      [
        [
          "docs publish-docs.yml intentional-docs",
          "page publish-docs.yml intentional secrets=DOCS_KEY,github_token",
        ],
        /a secret whose name starts with GITHUB_/,
      ],
    ];
    for (const [hooks, label] of stops) {
      const run = render(withModel({ ...intentionalAnswers, hooks }));
      assert.equal(run.result.status, "ended", JSON.stringify(hooks));
      assert.match(JSON.stringify(run.result), label, JSON.stringify(hooks));
      assert.deepEqual(filesIn(run.target), [], JSON.stringify(hooks));
    }
  });

  test("take a workflow of the repository's own whose name starts with run-", () => {
    const run = applied(
      withModel({
        ...intentionalAnswers,
        hooks: [
          "docs run-docs.yml intentional-docs",
          "page run-page.yaml intentional",
        ],
      }),
    );
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(Object.keys(plan.hooks), ["docs", "page"]);
  });

  test("write only plans the schema takes, for hooks with several targets and every token scope", () => {
    const run = applied(
      withModel({
        ...intentionalAnswers,
        hooks: [
          "docs publish-docs.yml intentional-docs follows=github-release,npm,homebrew permissions=contents:read,id-token:write,models:read,artifact-metadata:write",
          "page publish-docs.yml intentional follows=crates-io,github-release",
        ],
      }),
    );
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.hooks.docs.follows, [
      "github-release",
      "npm",
      "homebrew",
    ]);
  });
});

describe("approval paths in the interview", () => {
  test("defaults approval to false and omits approval workflows and setup items", () => {
    const run = applied(withModel(intentionalAnswers));
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.answers.approval, false);
    assert.equal(Object.hasOwn(application.answers, "approval_path"), false);
    assert.equal(
      Object.hasOwn(application.answers, "approval_environment"),
      false,
    );
    const paths = filesIn(run.target);
    assert.equal(paths.includes(".github/workflows/promote.yml"), false);
    assert.equal(
      paths.includes(
        ".github/actions/intentional-release/release/check-environment.sh",
      ),
      false,
    );
    const setup = setupList(run.result).join("\n");
    assert.doesNotMatch(
      setup,
      /GitHub environment|Intentional Release GitHub App|promote\.yml/,
    );
  });

  test("adds github-environment setup with administrator bypass disabled and keeps release.yml as trusted publisher", () => {
    const run = applied(
      withModel({
        ...intentionalAnswers,
        approval: true,
        approval_path: "github-environment",
        hooks: intentionalHooks,
      }),
    );
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.answers.approval, true);
    assert.equal(application.answers.approval_path, "github-environment");
    assert.equal(application.answers.approval_environment, "production");

    const paths = filesIn(run.target);
    assert.equal(paths.includes(".github/workflows/promote.yml"), false);
    assert.equal(
      paths.includes(
        ".github/actions/intentional-release/release/check-environment.sh",
      ),
      true,
    );

    const setup = setupList(run.result);
    const envItem = setup.find((line) =>
      line.includes("create the GitHub environment production"),
    );
    assert.ok(envItem);
    assert.match(envItem, /at least one required reviewer/);
    assert.match(envItem, /can_admins_bypass: false/);
    assert.match(
      envItem,
      /deployment branch and tag policy allowing version tags/,
    );
    assert.match(
      envItem,
      /version\.yml and release\.yml refuse to tag or proceed/,
    );
    assert.ok(
      setup.some((line) =>
        line.includes("off the Node.js version in the generated workflows"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("On crates.io") &&
          line.includes("workflow release.yml"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("On npmjs.com") &&
          line.includes("workflow release.yml"),
      ),
    );
    assert.doesNotMatch(
      setup.join("\n"),
      /Intentional Release GitHub App|promote\.yml/,
    );
  });

  test("adds service approval setup, renders promote.yml, and names promote.yml for trusted publishers and hooks", () => {
    const run = applied(
      withModel({
        ...intentionalAnswers,
        approval: true,
        approval_path: "service",
        hooks: intentionalHooks,
      }),
    );
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.answers.approval, true);
    assert.equal(application.answers.approval_path, "service");
    assert.equal(
      Object.hasOwn(application.answers, "approval_environment"),
      false,
    );

    const paths = filesIn(run.target);
    assert.equal(paths.includes(".github/workflows/promote.yml"), true);
    assert.equal(
      paths.includes(
        ".github/actions/intentional-release/release/check-environment.sh",
      ),
      false,
    );

    const setup = setupList(run.result);
    assert.ok(
      setup.some((line) =>
        line.includes("Install the Intentional Release GitHub App"),
      ),
    );
    assert.ok(
      setup.some((line) =>
        line.includes("off the Node.js version in the generated workflows"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("On crates.io") &&
          line.includes("workflow promote.yml"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("On npmjs.com") &&
          line.includes("workflow promote.yml"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes(
            "Add workflow_call to .github/workflows/publish-docs.yml",
          ) &&
          line.includes("when promote.yml calls it") &&
          line.includes("so promote.yml can pass them by name"),
      ),
    );
    assert.doesNotMatch(setup.join("\n"), /create the GitHub environment/);
  });

  test("validates approval_environment and accepts names with spaces or slashes", () => {
    for (const valid of ["production", "Production Release", "prod/us-east"]) {
      const run = applied(
        withModel({
          ...intentionalAnswers,
          approval: true,
          approval_path: "github-environment",
          approval_environment: valid,
        }),
      );
      assert.equal(
        run.read(".toha.json").applications[0].answers.approval_environment,
        valid,
      );
    }
    for (const invalid of [
      "",
      " production",
      "production ",
      "prod\nline",
      "a".repeat(256),
    ]) {
      const run = render(
        withModel({
          ...intentionalAnswers,
          approval: true,
          approval_path: "github-environment",
          approval_environment: invalid,
        }),
      );
      assert.notEqual(run.exit, 0, JSON.stringify(invalid));
      assert.deepEqual(filesIn(run.target), [], JSON.stringify(invalid));
    }
  });
});

describe("Worker interview", () => {
  const worker = withModel({
    targets: [],
    announce: false,
    deploy_target: "cloudflare-worker",
    cloudflare_worker_unit: "intentional-docs",
    cloudflare_worker_verify: "./verify",
  });
  test("Renovate leaves the Worker toolchain to the release template", () => {
    const path = ".github/intentional/renovate.json";
    const plain = applied(withModel(intentionalAnswers));
    const deployed = applied(worker);
    const plainRules = plain.read(path).packageRules;
    assert.equal(plainRules.length, 2);
    const rules = deployed.read(path).packageRules;
    assert.equal(rules.length, 3);
    assert.deepEqual(rules[0], plainRules[0]);
    assert.deepEqual(rules.at(-1).matchFileNames, [
      ".github/intentional/wrangler/**",
    ]);
    assert.equal(rules.at(-1).enabled, false);
    const setup = setupList(deployed.result).join("\n");
    assert.match(
      setup,
      /extend \.github\/intentional\/renovate,.*ignore \.github\/intentional\/wrangler\//,
    );
    assert.doesNotMatch(setupList(plain.result).join("\n"), /wrangler/);
  });
  test("Renovate leaves the Node.js version of the generated workflows to the release template", () => {
    const folder = ".github/workflows/";
    for (const [name, answers, expected] of [
      [
        "npm",
        withModel(intentionalAnswers),
        ["build.yml", "publish-npm.yml", "smoke.yml"],
      ],
      ["Worker", worker, ["build.yml", "deploy-cloudflare-worker.yml"]],
      [
        "npm and Worker",
        {
          ...withModel(intentionalAnswers),
          deploy_target: "cloudflare-worker",
          cloudflare_worker_unit: "intentional-docs",
          cloudflare_worker_verify: "./verify",
        },
        [
          "build.yml",
          "deploy-cloudflare-worker.yml",
          "publish-npm.yml",
          "smoke.yml",
        ],
      ],
      [
        "neither",
        withModel({
          ...intentionalAnswers,
          targets: intentionalAnswers.targets.filter((kind) => kind !== "npm"),
        }),
        [],
      ],
    ]) {
      const run = applied(answers);
      // The rule names the generated workflows that set up Node.js and no
      // others, so a workflow of the repository's own keeps its updates.
      const settingNode = filesIn(run.target)
        .filter(
          (path) =>
            path.startsWith(folder) &&
            readFileSync(join(run.target, path), "utf8").includes(
              "node-version:",
            ),
        )
        .sort();
      assert.deepEqual(
        settingNode,
        expected.map((file) => folder + file),
        name,
      );
      const rules = run
        .read(".github/intentional/renovate.json")
        .packageRules.filter((rule) =>
          rule.matchPackageNames?.includes("actions/node-versions"),
        );
      assert.equal(rules.length, expected.length ? 1 : 0, name);
      if (!expected.length) continue;
      const { description, matchFileNames, ...rule } = rules[0];
      assert.ok(description, name);
      // Renovate matches a glob whatever its case. A regular expression keeps
      // the rule off a Build.yml beside the generated build.yml.
      const patterns = matchFileNames.map((pattern) => {
        assert.match(pattern, /^\/\^.*\$\/$/, name);
        return new RegExp(pattern.slice(1, -1));
      });
      const matched = (paths) =>
        paths.filter((path) => patterns.some((each) => each.test(path))).sort();
      assert.deepEqual(matched(filesIn(run.target)), settingNode, name);
      assert.equal(patterns.length, settingNode.length, name);
      assert.deepEqual(
        matched([
          `${folder}Build.yml`,
          `${folder}build-yml`,
          `${folder}my-build.yml`,
          `${folder}build.yml.bak`,
          `docs/${folder}build.yml`,
        ]),
        [],
        name,
      );
      assert.deepEqual(
        rule,
        {
          matchManagers: ["github-actions"],
          matchDepTypes: ["uses-with"],
          matchPackageNames: ["actions/node-versions"],
          enabled: false,
        },
        name,
      );
    }
  });
  test("Renovate excludes the toolchain in the template source", () => {
    const config = JSON.parse(
      readFileSync(new URL("../renovate.json", import.meta.url), "utf8"),
    );
    assert.ok(
      config.packageRules.some(
        (rule) =>
          rule.enabled === false &&
          rule.matchFileNames?.includes(
            "templates/release-chain/template/.github/intentional/**",
          ),
      ),
    );
  });
  test("deploy-only plans keep deployment order independent of publishers", () => {
    const result = applied({
      ...worker,
      environments: "test staging production",
      cloudflare_worker_config: "site/wrangler.jsonc",
      cloudflare_worker_build: "owner/setup@main",
      cloudflare_worker_d1: "DB DB2",
    });
    const plan = result.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.targets, {});
    assert.deepEqual(plan.deploy, {
      kind: "cloudflare-worker",
      release_unit: "intentional-docs",
    });
    assert.deepEqual(plan.environments, ["test", "staging", "production"]);
    assert.ok(!filesIn(result.target).includes(".github/workflows/smoke.yml"));
    const setup = setupList(result.result).join("\n");
    for (const phrase of [
      "test staging production",
      "site/wrangler.jsonc",
      "owner/setup@main",
      "./verify",
      "version-id",
      "DB DB2",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "Account › Secrets Store › Edit",
      "dispatch tags",
      "production without required reviewers",
    ])
      assert.ok(setup.includes(phrase), phrase);
  });
  test("validates configuration, deployment order, recipes and migration bindings", () => {
    for (const [key, values] of Object.entries({
      cloudflare_worker_config: [
        "../wrangler.json",
        "/wrangler.toml",
        "foo//wrangler.jsonc",
        "a/./wrangler.json",
        "C:/wrangler.json",
        "sub\\wrangler.json",
        "config.json",
      ],
      environments: [
        "production",
        "production staging",
        "production staging production",
        "staging staging production",
        "Prod production",
        "qa_us production",
        `${"x".repeat(64)} production`,
      ],
      cloudflare_worker_build: ["../bad"],
      cloudflare_worker_verify: ["", "org/action"],
      cloudflare_worker_d1: ["DB DB", "a-b", "3DB"],
    }))
      for (const value of values)
        assert.notEqual(
          render({ ...worker, [key]: value }).result.status,
          "applied",
          key + value,
        );
    const defaults = applied({
      ...worker,
      cloudflare_worker_build: "",
      cloudflare_worker_d1: "",
    });
    assert.deepEqual(
      defaults.read(".github/intentional/plan.json").environments,
      ["staging", "production"],
    );
  });
  test("reserves one workflow slot and file only when deploying", () => {
    const hooks = Array.from(
      { length: 34 },
      (_, i) => `h${i} h${i}.yml intentional`,
    );
    applied({ ...worker, hooks: hooks.slice(1) });
    assert.match(
      JSON.stringify(render({ ...worker, hooks }).result),
      /at most 33/,
    );
    hooks[0] = "other deploy-cloudflare-worker.yml intentional";
    assert.match(
      JSON.stringify(render({ ...worker, hooks: hooks.slice(0, 1) }).result),
      /workflow the template writes/,
    );
    applied(withModel({ hooks, targets: [] }));
  });
});
