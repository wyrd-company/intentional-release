import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  applied,
  assertValidPlan,
  filesIn,
  intentionalAnswers,
  intentionalModel,
  reansweredAsPerson,
  render,
  scratch,
  setupList,
  template,
  templateActions,
  updatedAsPerson,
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
  ".github/actions/intentional-release/download/smoke-npm.sh",
  ".github/actions/intentional-release/install/action.yml",
  ".github/actions/intentional-release/install/check-pin.sh",
  ".github/actions/intentional-release/publish/cargo-config.sh",
  ".github/actions/intentional-release/publish/crates.sh",
  ".github/actions/intentional-release/publish/download.sh",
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
  ".github/actions/intentional-release/standalone-refs.sh",
  ".github/actions/intentional-release/start/start.sh",
  ".github/actions/intentional/action.yml",
  ".github/intentional/plan.json",
  ".github/intentional/renovate.json",
  ".github/workflows/abandon.yml",
  ".github/workflows/announce.yml",
  ".github/workflows/build.yml",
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

// The Intentional pin in template.yml, read here so a pin update needs no test change.
const intentionalPin = JSON.parse(
  execFileSync(
    "yq",
    ["-o=json", ".data.intentional", join(template, "template.yml")],
    {
      encoding: "utf8",
    },
  ),
);
// The recorded CLI's setup: the line, Renovate's preset, and the Action to
// allow.
const actionAllowSetup = [
  `- .github/actions/intentional/action.yml records the Intentional CLI this chain runs, ${intentionalPin.version} at first. This template runs releases in the compatibility line ${intentionalPin.line} from ${intentionalPin.minimum}; when the file records an older release or another line, move it to such a release in the same pull request as this template, as https://intentional.foo/docs/release/adopt/#the-intentional-cli describes. To let Renovate move it within the line, add "local>OWNER/REPO//.github/intentional/renovate", with this repository's owner and name, to extends in your Renovate configuration. Dependabot is not supported yet; with Dependabot, move the recorded release by hand, as that page describes.`,
  `- If your organization or repository allows only selected actions, allow ${intentionalPin.repository}@*, whose Action at the recorded commit installs Intentional in every workflow of this chain. An entry for one commit would block each new pin your dependency bot proposes.`,
];

const intentionalSetup = [
  "- Retire any previous release and publication workflows and their unused scripts so they do not run alongside this chain. Migrate workflows that still need to run as release hooks, as the release hooks guide at https://intentional.foo/docs/release/hooks/ describes.",
  "- If you use Renovate, add the generated workflow exclusion rule in the README so it does not change the template-owned Node pin.",
  "- Add the action ./.github/actions/build-release, which builds the GitHub Release's files for one build: given the inputs target and output-directory, it writes the files of the build named by target to output-directory. build.yml runs it for each of x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-pc-windows-msvc.",
  "- Have ./.github/actions/build-release take the input rehearsal, false by default. rehearse.yml sets it to true when it builds a commit that has no version tag, so the action must then skip any check that needs one.",
  "- Add the action ./.github/actions/smoke-release, which installs and tests the GitHub Release's staged files for one build, given the inputs target, version and files-directory.",
  "- Have ./.github/actions/smoke-release take the input archive-directory: the folder the chain extracted the build's archive into, for each build you named an archive for (x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-pc-windows-msvc), and empty for the others. Test the extracted files there instead of extracting the archive again.",
  "- Have ./.github/actions/smoke-release add the installed files to PATH through GITHUB_PATH. The root Action must default to the files of its own commit's version and use the installed files when their version matches.",
  "- Add the action ./.github/actions/homebrew-formula, which writes the Homebrew formula: given the inputs release, version, files-directory and output, release is the staging GitHub Release tag (for example package@1.2.3) and version is the release unit's bare version (for example 1.2.3). Use release in archive download URLs and version for the formula version; write the formula to output using the files in files-directory.",
  ...actionAllowSetup,
  "- Reserve intentional-release/ for the release chain. In your branch protection rules and rulesets, allow GitHub Actions to create, force-push and delete intentional-release/in-flight. A rule blocking creation of intentional-release/in-flight also refuses the release tags pushed with it.",
  "- Set the repository's artifact and log retention to at least 30 days so you can re-run failed release jobs.",
  "- On crates.io, add a trusted publisher for this repository and the workflow release.yml to each crate: intentional-core, intentional-cli. crates.io trusts the workflow that calls publish-crates-io.yml.",
  "- Keep .cargo/config.toml and .cargo/config out of the repository's root. publish-crates-io.yml runs Cargo there with the crates.io token and refuses to publish when the tagged commit has either, because a Cargo config can choose a credential provider, proxy or registry that receives the token.",
  "- On npmjs.com, add a trusted publisher for this repository and the workflow release.yml to each package, and let it publish with npm publish: @wyrd-company/intentional. npm trusts the workflow that calls publish-npm.yml. Add it shortly before this repository's first release: npm expires a trusted publisher that no publish has used within two days of its creation. If it expires first, delete it and create it again, then re-run the failed jobs of the release's run within two days.",
  "- Have each npm installer honour INTENTIONAL_RELEASE_FILES, the directory holding this release's staged files. smoke.yml sets it before installing the packed package. Resolve a relative path from the directory where npm was invoked (npm exposes it as INIT_CWD), not the package directory. When it is unset, the installer uses its normal download path.",
  "- Let publish-homebrew.yml push to wyrd-company/homebrew-tools: the step needs an SSH key with write access to that repository, saved as the Actions secret FORMULAE_PUBLISH_KEY. It can be an organization secret shared by every product that publishes to the tap.",
  "- Add the action ./.github/actions/announce-release. It takes release (the release's tag), release-url (the public GitHub Release URL, or empty when there is no GitHub Release target), and notes (the Markdown release notes). The dispatch tag in release can name a different release unit from the GitHub Release unit that supplies release-url and notes. If the action needs a credential, set the Actions secret INTENTIONAL_ANNOUNCEMENT_SECRET. The action receives it as an environment variable of that name. If the destination needs several values, store them together in that secret, for example as JSON.",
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
  });

  test("records the answers in .toha.json", () => {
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

  describe("a release model without an npm projection", () => {
    const withoutNpm = structuredClone(intentionalModel);
    for (const unit of Object.values(withoutNpm.release_units)) {
      unit.projections = unit.projections.filter(
        ({ adapter }) => adapter !== "npm",
      );
    }
    const { npm_unit, npm_packages, npm_stand_in, npm_from_release, ...rest } =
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
      "targets",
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

  test("renders the standalone chain for every set of the offered targets", () => {
    const offered = [
      "github-release",
      "crates-io",
      "npm",
      "homebrew",
      "github-action-major-tag",
    ];
    const answers = {
      github_release_archives: [],
      github_release_builds: ["linux ubuntu-latest"],
      crates_io_packages: ["example"],
      npm_packages: ["@example/cli"],
      homebrew_tap: "example/homebrew-tap",
    };
    for (let mask = 1; mask < 2 ** offered.length; mask += 1) {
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
      // The scripts only the registries use come with their targets.
      const registryScripts = {
        "download/smoke-npm.sh": targets.includes("npm"),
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
    const branchesItem =
      "- Reserve intentional-release/ for the release chain. In your branch protection rules and rulesets, allow GitHub Actions to create, force-push and delete intentional-release/in-flight, intentional-release/next and intentional-release/candidate. A rule blocking creation of intentional-release/in-flight also refuses the release tags pushed with it.";
    const candidateItem =
      "- You can delete intentional-release/candidate once no release pull request is open and the latest release on the default branch is tagged.";
    const [
      retire,
      renovate,
      build,
      rehearsal,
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
      smoke,
      archive,
      action,
      formula,
      ...actionAllowSetup,
      actionsItem,
    ];
    const tail = [branchesItem, candidateItem, retention, ...credentials];
    assert.deepEqual(setupList(route.result), [...head, ...tail]);
    assert.deepEqual(setupList(stricter.result), [
      ...head,
      stricterItem,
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

  test("asks no level and lists no move for an answer that names one", () => {
    const run = applied(withModel({ ...intentionalAnswers, level: "tracked" }));
    assert.ok(
      run.result.messages.includes(
        'warning: answer for "level" was not used: the question was skipped',
      ),
    );
    const [application] = run.read(".toha.json").applications;
    assert.equal(Object.hasOwn(application.answers, "level"), false);
    assert.deepEqual(setupList(run.result), intentionalSetup);
    assert.doesNotMatch(run.result.messages.at(-1), /service chain/);
  });
});

// A repository an earlier version of the template rendered on the service
// chain, whose record holds the level that version asked, as the Intentional
// CLI's does. The test adopts with this template, records the level as the
// earlier version would have, and updates to a later revision of this
// template, as a maintainer updates from their record. Toha updates from a
// template's recorded revision, so the template is a Git repository here, as
// it is when adopters apply it from GitHub.
describe("a repository the service chain released", () => {
  const git = (...args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  const revise = (copy) => {
    appendFileSync(join(copy, "template.yml"), "# A later revision.\n");
    git("-C", copy, "commit", "-qam", "revise");
  };
  // With reanswered, the update answers the interview again with them.
  const moved = (answers, reanswered) => {
    const copy = mkdtempSync(join(scratch, "template-repository-"));
    cpSync(template, copy, { recursive: true });
    git("init", "--quiet", copy);
    git("-C", copy, "add", "-A");
    git("-C", copy, "commit", "-qm", "template");
    const templateCopy = `file://${copy}`;
    const adopted = applied(answers, { templateCopy, modelFile: true });
    const record = join(adopted.target, ".toha.json");
    const applications = JSON.parse(readFileSync(record, "utf8"));
    Object.assign(applications.applications[0].answers, {
      reaches_users: true,
      reaches_pipelines: true,
      reaches_accounts: false,
      level: "tracked",
    });
    writeFileSync(record, `${JSON.stringify(applications, null, 2)}\n`);
    git("-C", adopted.target, "add", "-A");
    git("-C", adopted.target, "commit", "-qm", "adopt on the service chain");
    revise(copy);
    const options = { templateCopy, root: adopted.root };
    const update = reanswered
      ? reansweredAsPerson(adopted.target, reanswered, options)
      : updatedAsPerson(adopted.target, options);
    assert.equal(update.exit, 0, update.output);
    const lines = update.output.split("\n");
    return {
      ...adopted,
      copy,
      templateCopy,
      output: update.output,
      steps: lines.filter((line) => /^\d+\. /.test(line)),
      setup: lines.filter((line) => line.startsWith("- ")),
    };
  };

  test("lists the move in the design's order when the record holds a level", () => {
    const run = moved({
      ...intentionalAnswers,
      hooks: ["docs publish-docs.yml intentional-docs follows=github-release"],
    });
    assert.match(
      run.output,
      /This update moves this repository from the service chain, which Intentional Release follows, to the standalone chain, which releases in one run of release\.yml\. The two chains must not both publish, so do these in order:/,
    );
    assert.deepEqual(run.steps, [
      "1. On crates.io, add a trusted publisher for this repository and the workflow release.yml to each crate, beside the one that names publish-crates-io.yml, so a release on either chain can publish: intentional-core, intentional-cli.",
      "2. Disable version.yml, in the Actions tab or with gh workflow disable version.yml, and wait until no run of it is queued or in progress.",
      "3. Confirm by hand that the service chain has no release active or queued for this repository: every release Intentional Release follows for it has ended, as its Intentional Release check shows, any release held at a failed step has been retried or abandoned, and no run is queued or in progress of release.yml, smoke.yml, announce.yml or abandon.yml, or of any publish-<target>.yml or run-<hook>.yml the service chain had: publish-github-release.yml, publish-crates-io.yml, publish-npm.yml, publish-homebrew.yml, publish-github-action-major-tag.yml and run-docs.yml for the targets and hooks these answers name, and any for a target or hook they no longer name. The release chain does not check this for you.",
      "4. Merge this update. It deletes the service chain's files you never changed; remove any of these it leaves: every .github/workflows/run-<hook>.yml (run-docs.yml for the hooks these answers name), the .github/workflows/publish-<target>.yml of any target these answers no longer name, .github/actions/intentional-release/report/, .github/actions/intentional-release/verify/ and .github/actions/intentional-release/publish/older-anchors.mjs.",
      "5. Reserve intentional-release/ for the release chain. In your branch protection rules and rulesets, allow GitHub Actions to create, force-push and delete intentional-release/in-flight. A rule blocking creation of intentional-release/in-flight also refuses the release tags pushed with it. Set the repository's artifact and log retention to at least 30 days so you can re-run failed release jobs.",
      "6. On npmjs.com, add a trusted publisher for this repository and the workflow release.yml to each package, beside the one that names publish-npm.yml, which stays until the last step, and let it publish with npm publish: @wyrd-company/intentional. npm trusts the workflow that calls publish-npm.yml, and keeps up to ten trusted publishers for a package. Do this last before the first release on the standalone chain, which has to reach npm within two days: npm expires a trusted publisher that no publish has used within two days of its creation. If it expires first, delete it and create it again, then re-run the failed jobs of the release's run within two days.",
      "7. Enable version.yml again, and make sure a successful run of CI on a push to the current tip of the default branch completes while it is enabled. Re-run that run if it finished while version.yml was disabled, so the first release on the standalone chain is cut only once this setup is done.",
      "8. Once that first release has published, remove what only the service chain used: uninstall the Intentional Release GitHub App from this repository, delete the branches under intentional-release/cut/ and intentional-release/anchor/, and delete every trusted publisher on npm or crates.io that names publish-npm.yml or publish-crates-io.yml, including those of a package or crate these answers no longer name.",
    ]);
    // The rest of the setup leaves out what the steps give.
    const given = [
      "- Reserve intentional-release/",
      "- Set the repository's artifact and log retention",
      "- On crates.io, add a trusted publisher",
      "- On npmjs.com, add a trusted publisher",
    ];
    const rest = intentionalSetup.filter(
      (line) => !given.some((start) => line.startsWith(start)),
    );
    assert.deepEqual(run.setup, [
      ...rest.slice(0, -1),
      "- Add workflow_call to .github/workflows/publish-docs.yml with no required inputs. Remove triggers for tag pushes, tag creation and GitHub Releases. Make its event checks and payload reads work when release.yml calls it in a workflow_dispatch run. Use github.ref_name for the run's dispatch tag and github.sha for the release commit. The call grants contents:read.",
      rest.at(-1),
    ]);
  });

  test("numbers only the steps a repository's targets call for", () => {
    const run = moved({
      ...intentionalAnswers,
      targets: ["github-release", "github-action-major-tag"],
      announce: false,
      requires_pull_requests: true,
    });
    assert.deepEqual(
      // The first sentence of each step.
      run.steps.map((step) => step.match(/^\d+\. .*?\.(?= |$)/)[0]),
      [
        "1. Disable version.yml, in the Actions tab or with gh workflow disable version.yml, and wait until no run of it is queued or in progress.",
        "2. Confirm by hand that the service chain has no release active or queued for this repository: every release Intentional Release follows for it has ended, as its Intentional Release check shows, any release held at a failed step has been retried or abandoned, and no run is queued or in progress of release.yml, smoke.yml, announce.yml or abandon.yml, or of any publish-<target>.yml or run-<hook>.yml the service chain had: publish-github-release.yml and publish-github-action-major-tag.yml for the targets and hooks these answers name, and any for a target or hook they no longer name.",
        "3. Merge this update.",
        "4. Reserve intentional-release/ for the release chain.",
        "5. Enable version.yml again, and make sure a successful run of CI on a push to the current tip of the default branch completes while it is enabled.",
        "6. Once that first release has published, remove what only the service chain used: uninstall the Intentional Release GitHub App from this repository, delete the branches under intentional-release/cut/ and intentional-release/anchor/, and delete every trusted publisher on npm or crates.io that names publish-npm.yml or publish-crates-io.yml, including those of a package or crate these answers no longer name.",
      ],
    );
    assert.match(
      run.steps[3],
      /delete intentional-release\/in-flight, intentional-release\/next and intentional-release\/candidate\./,
    );
    assert.match(
      run.steps[2],
      /remove any of these it leaves: every \.github\/workflows\/run-<hook>\.yml, the \.github\/workflows\/publish-<target>\.yml of any target these answers no longer name, \.github\/actions\/intentional-release\/report\/,/,
    );
  });

  test("covers the workflows and trusted publishers of a target and a hook a re-answered update drops", () => {
    const site = "site publish-site.yml intentional follows=github-release";
    const docs = "docs publish-docs.yml intentional-docs";
    const {
      npm_unit,
      npm_packages,
      npm_stand_in,
      npm_from_release,
      ...withoutNpm
    } = intentionalAnswers;
    const run = moved(
      { ...intentionalAnswers, hooks: [site, docs] },
      {
        ...withoutNpm,
        targets: intentionalAnswers.targets.filter((name) => name !== "npm"),
        hooks: [docs],
        default_branch: "main",
      },
    );
    const [application] = run.read(".toha.json").applications;
    assert.equal(application.answers.targets.includes("npm"), false);
    assert.deepEqual(application.answers.hooks, [docs]);
    assert.equal(Object.hasOwn(application.answers, "level"), false);
    // No new npm trusted publisher, and the old chain's npm workflow,
    // site's wrapper and npm's old trusted publisher are each covered,
    // though these answers name neither.
    assert.equal(run.steps.length, 7);
    assert.ok(run.steps.every((step) => !step.includes("On npmjs.com")));
    const [, , drain, merge, , , cleanup] = run.steps;
    assert.match(
      drain,
      /or of any publish-<target>\.yml or run-<hook>\.yml the service chain had: publish-github-release\.yml, publish-crates-io\.yml, publish-homebrew\.yml, publish-github-action-major-tag\.yml and run-docs\.yml for the targets and hooks these answers name, and any for a target or hook they no longer name\./,
    );
    assert.match(
      merge,
      /every \.github\/workflows\/run-<hook>\.yml \(run-docs\.yml for the hooks these answers name\), the \.github\/workflows\/publish-<target>\.yml of any target these answers no longer name,/,
    );
    assert.match(
      cleanup,
      /delete every trusted publisher on npm or crates\.io that names publish-npm\.yml or publish-crates-io\.yml, including those of a package or crate these answers no longer name\.$/,
    );
  });

  test("records no level or reach answer, so the next update lists no move", () => {
    const run = moved(intentionalAnswers);
    const [application] = run.read(".toha.json").applications;
    for (const id of [
      "reaches_users",
      "reaches_pipelines",
      "reaches_accounts",
      "level",
    ]) {
      assert.equal(Object.hasOwn(application.answers, id), false, id);
    }
    git("-C", run.target, "add", "-A");
    git("-C", run.target, "commit", "-qm", "move");
    revise(run.copy);
    const next = updatedAsPerson(run.target, {
      templateCopy: run.templateCopy,
      root: run.root,
    });
    assert.equal(next.exit, 0, next.output);
    assert.doesNotMatch(next.output, /service chain/);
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
