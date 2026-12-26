import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  actionlint,
  applied,
  assertValidPlan,
  fixturePath,
  intentionalModel,
  render,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const apt = {
  linux_packages_apt_source: "https://repo.wyrd.foo/apt stable main",
  linux_packages_apt_key: "https://repo.wyrd.foo/pubkey.asc",
};
const rpm = {
  linux_packages_rpm_repository: "https://repo.wyrd.foo/wyrd.repo",
};
const answers = {
  release_model: intentionalModel,
  targets: ["github-release", "linux-packages"],
  github_release_unit: "intentional",
  github_release_builds: ["linux ubuntu-latest"],
  github_release_recipe: "./.github/actions/build-release",
  github_release_smoke_recipe: "./.github/actions/smoke-release",
  github_release_rehearse: false,
  linux_packages: ["toha toha --version"],
  linux_packages_submit_recipe: "./.github/actions/submit-packages",
  announce: false,
};

test("Linux packages share the GitHub Release unit and record only selected repositories", () => {
  for (const repositories of [
    apt,
    rpm,
    { ...apt, ...rpm, linux_packages_aur: ["toha-bin toha --version"] },
  ]) {
    const run = applied({ ...answers, ...repositories });
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.targets["linux-packages"], {
      kind: "linux-packages",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        packages: ["toha"],
        architectures: ["amd64", "arm64"],
        ...(repositories.linux_packages_apt_source && {
          apt: {
            url: "https://repo.wyrd.foo/apt",
            suite: "stable",
            component: "main",
            key: apt.linux_packages_apt_key,
          },
        }),
        ...(repositories.linux_packages_rpm_repository && {
          rpm: { repository_file: rpm.linux_packages_rpm_repository },
        }),
        ...(repositories.linux_packages_aur && {
          aur: { packages: ["toha-bin"] },
        }),
      },
    });
  }
});

test("Renovate leaves the Linux test systems on the current distribution images", () => {
  const folder = ".github/actions/intentional-release/linux-packages/";
  const linux = applied({ ...answers, ...apt });
  const rules = linux.read(".github/intentional/renovate.json").packageRules;
  assert.deepEqual(
    rules.filter((rule) => rule.enabled === false).map((r) => r.matchFileNames),
    [[`${folder}**`]],
  );
  assert.ok(
    setupList(linux.result).some(
      (line) => line.includes("Renovate") && line.includes(folder),
    ),
  );
  const own = JSON.parse(
    readFileSync(new URL("../renovate.json", import.meta.url), "utf8"),
  );
  assert.ok(
    own.packageRules.some(
      (rule) =>
        rule.enabled === false &&
        rule.matchFileNames?.includes(
          `templates/release-chain/template/${folder}**`,
        ),
    ),
  );
  const { targets, linux_packages, linux_packages_submit_recipe, ...plain } =
    answers;
  const without = applied({ ...plain, targets: ["github-release"] });
  assert.equal(
    without.read(".github/intentional/renovate.json").packageRules.length,
    1,
  );
});

for (const [name, change, message] of [
  [
    "missing GitHub Release",
    { targets: ["linux-packages"] },
    /need the GitHub Release target/,
  ],
  [
    "missing repository",
    { linux_packages_apt_source: "" },
    /need an APT or RPM repository/,
  ],
  [
    "missing APT key",
    { linux_packages_apt_key: "" },
    /APT source needs the URL of its public key/,
  ],
  [
    "duplicate package",
    { linux_packages: ["toha true", "toha false"] },
    /Linux package is named more than once/,
  ],
  [
    "duplicate AUR package",
    { linux_packages_aur: ["toha-bin true", "toha-bin false"] },
    /AUR package is named more than once/,
  ],
  [
    "arm64-only AUR package",
    {
      linux_packages_architectures: ["arm64"],
      linux_packages_aur: ["toha-bin true"],
    },
    /builds AUR packages on amd64/,
  ],
  [
    "duplicate secret",
    { linux_packages_secrets: "Key,KEY" },
    /submit secret is named more than once/,
  ],
  [
    "reserved secret",
    { linux_packages_secrets: "github_key" },
    /starts with GITHUB_/,
  ],
]) {
  test(`the Linux packages interview refuses a ${name}`, () => {
    const { result } = render({ ...answers, ...apt, ...change });
    assert.equal(result.kind, "stop", JSON.stringify(result));
    assert.match(result.label, message);
  });
}

test("Linux packages are absent from a prerelease plan", () => {
  const run = applied({ ...answers, ...apt });
  const select = (version) => {
    const result = spawnSync(
      "jq",
      [
        "-L",
        join(run.target, ".github/actions/intentional-release"),
        "--arg",
        "version",
        version,
        'include "release-targets"; release_targets([{id: "intentional", version: $version}]) | keys',
        join(run.target, ".github/intentional/plan.json"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(select("0.6.2"), ["github-release", "linux-packages"]);
  assert.deepEqual(select("0.6.2-beta.1"), ["github-release"]);
});

test("matches package metadata, including architecture-independent files and packaging revisions", () => {
  const run = applied({ ...answers, ...apt, ...rpm });
  const directory = join(run.root, "files");
  const bin = join(run.root, "bin");
  mkdirSync(directory);
  mkdirSync(bin);
  for (const program of ["dpkg-deb", "rpm"]) {
    writeFileSync(
      join(bin, program),
      [
        "#!/usr/bin/env bash",
        "if [[ $0 == */rpm ]]; then",
        '  cat "$4"',
        "else",
        "  case $3 in",
        '    Package) cut -f1 "$2" ;;',
        '    Architecture) cut -f2 "$2" ;;',
        '    Version) cut -f3 "$2" ;;',
        "  esac",
        "fi",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  }
  const file = (name, contents) =>
    writeFileSync(join(directory, name), contents);
  file("wrong-arch.deb", "toha\ti386\t9.0.0");
  file("wrong-name.deb", "another\tamd64\t9.0.0");
  file("arbitrary-name.deb", "toha\tall\t2:0.6.2-3");
  file("unrelated-name.rpm", "toha\taarch64\t0.6.2\t0:0.6.2-4");
  const find = (format, arch, version = "0.6.2") =>
    spawnSync(
      "bash",
      [
        join(
          run.target,
          ".github/actions/intentional-release/linux-packages/package.sh",
        ),
        directory,
        format,
        arch,
        "toha",
        version,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
  for (const arch of ["amd64", "arm64"]) {
    const deb = find("deb", arch);
    assert.equal(deb.status, 0, deb.stderr);
    assert.equal(deb.stdout, `${directory}/arbitrary-name.deb\t2:0.6.2-3\n`);
  }
  const rpmMatch = find("rpm", "arm64");
  assert.equal(rpmMatch.status, 0, rpmMatch.stderr);
  assert.equal(rpmMatch.stdout, `${directory}/unrelated-name.rpm\t0:0.6.2-4\n`);
  const missing = find("rpm", "amd64");
  assert.equal(missing.status, 1);
  assert.match(
    missing.stderr,
    /toha \(rpm, amd64\) has no matching staged file/,
  );
  const outdated = find("rpm", "arm64", "0.6.3");
  assert.equal(outdated.status, 1);
  assert.match(
    outdated.stderr,
    /toha \(rpm, arm64\).*version 0\.6\.2 .*expected 0\.6\.3/,
  );
  file("duplicate.deb", "toha\tamd64\t0.6.2");
  const duplicate = find("deb", "amd64");
  assert.equal(duplicate.status, 1);
  assert.match(
    duplicate.stderr,
    /toha \(deb, amd64\).*two staged matches: arbitrary-name.deb and duplicate.deb/,
  );
});

const scriptPath = (name) =>
  [".github/actions/intentional-release/linux-packages", name].join("/");

const yaml = (file) => {
  const result = spawnSync("yq", ["-o=json", ".", file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const workflow = (run, name) =>
  yaml(join(run.target, ".github/workflows", `${name}.yml`));

const withAUR = {
  ...answers,
  ...apt,
  ...rpm,
  linux_packages_aur: ["toha-bin toha --version"],
  linux_packages_secrets: "Publisher_Key,Publisher_Token",
  github_release_rehearse: true,
  github_release_archives: ["linux app.tar.gz"],
};

const runBash = (run, command, env = {}) =>
  spawnSync("bash", ["-e", "-o", "pipefail", "-c", command], {
    cwd: run.target,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

const step = (job, name) => {
  const found = job.steps.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
};

test("renders Linux jobs and secret grants on both approval paths", () => {
  for (const path of ["github-environment", "service"]) {
    const run = applied({
      ...withAUR,
      approval: true,
      approval_path: path,
      hooks: ["after-packages after.yml intentional follows=linux-packages"],
    });
    const caller = workflow(run, path === "service" ? "promote" : "release");
    const release = workflow(run, "release");
    const publish = workflow(run, "publish-linux-packages");
    const smoke = workflow(run, "smoke");
    const rehearse = workflow(run, "rehearse");
    const publishCall = caller.jobs["publish-linux-packages"];
    assert.deepEqual(publishCall.permissions, { contents: "read" });
    assert.ok(publishCall.needs.includes("publish-github-release"));
    assert.ok(
      caller.jobs["hook-after-packages"].needs.includes(
        "publish-linux-packages",
      ),
    );
    assert.deepEqual(Object.keys(publishCall.secrets), [
      "PUBLISHER_KEY",
      "PUBLISHER_TOKEN",
    ]);
    assert.deepEqual(
      Object.keys(publish.on.workflow_call.secrets),
      Object.keys(publishCall.secrets),
    );
    assert.deepEqual(Object.keys(publish.jobs), [
      "download",
      "submit",
      "served",
      "served-aur",
    ]);
    for (const job of Object.values(publish.jobs)) {
      assert.deepEqual(job.permissions, { contents: "read" });
    }
    assert.ok(
      release.jobs["smoke-linux-packages"].with.step ===
        "smoked:linux-packages",
    );
    assert.deepEqual(smoke.jobs.download.permissions, { contents: "write" });
    assert.deepEqual(smoke.jobs["linux-dry-run"].permissions, {
      contents: "read",
    });
    assert.deepEqual(smoke.jobs["linux-install"].permissions, {
      contents: "read",
    });
    assert.match(
      step(smoke.jobs["linux-install"], "Install staged packages").run,
      /install\.sh smoke/,
    );
    assert.match(
      step(rehearse.jobs["linux-install"], "Install staged packages").run,
      /install\.sh clean/,
    );
    assert.match(
      step(publish.jobs.served, "Install from the package repository").run,
      /install\.sh served/,
    );
    assert.match(
      step(publish.jobs["served-aur"], "Build and install from the AUR").run,
      /served-aur\.sh/,
    );
    assert.ok(
      rehearse.jobs["linux-install"].steps.every(
        ({ uses }) => uses !== withAUR.linux_packages_submit_recipe,
      ),
    );
    const publishStep = step(publish.jobs.submit, "Submit the release files");
    assert.deepEqual(
      Object.keys(publishStep.env),
      Object.keys(publishCall.secrets),
    );
    assert.equal(publishStep.with["dry-run"], "false");
    const dryRun = step(
      smoke.jobs["linux-dry-run"],
      "Dry-run the submit action",
    );
    assert.equal(dryRun.with["dry-run"], "true");
    assert.equal(dryRun.env, undefined);
    assert.equal(dryRun.uses, publishStep.uses);
    assert.deepEqual(publish.jobs.served.needs, ["download", "submit"]);
    assert.deepEqual(publish.jobs["served-aur"].needs, ["download", "submit"]);
    assert.ok(
      setupList(run.result).some((line) =>
        /Provide .*submit-packages.*PUBLISHER_KEY/.test(line),
      ),
    );

    cpSync(
      fixturePath("intentional-actions"),
      join(run.target, ".github/actions"),
      { recursive: true },
    );
    writeFileSync(
      join(run.target, ".github/workflows/after.yml"),
      "on: workflow_call\njobs:\n  fixture:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo fixture\n",
    );
    actionlint(run.target);

    const output = join(run.root, "outputs");
    const matrix = runBash(run, `bash ${scriptPath("plan.sh")}`, {
      GITHUB_OUTPUT: output,
    });
    assert.equal(matrix.status, 0, matrix.stderr);
    const [settings, strategy] = readFileSync(output, "utf8")
      .trim()
      .split("\n");
    assert.deepEqual(
      JSON.parse(settings.slice("consumer-path=".length)),
      run.read(".github/intentional/plan.json").targets["linux-packages"]
        .consumer_path,
    );
    assert.deepEqual(JSON.parse(strategy.slice("matrix=".length)).include, [
      { format: "deb", architecture: "amd64", runner: "ubuntu-latest" },
      { format: "rpm", architecture: "amd64", runner: "ubuntu-latest" },
      { format: "deb", architecture: "arm64", runner: "ubuntu-24.04-arm" },
      { format: "rpm", architecture: "arm64", runner: "ubuntu-24.04-arm" },
    ]);
  }
});

test("the Linux submit action follows the shared action reference rule", () => {
  const refused = render({
    ...withAUR,
    linux_packages_submit_recipe: "./../outside",
  });
  assert.equal(refused.exit, 4);
  assert.deepEqual(Object.keys(refused.result.errors), [
    "linux_packages_submit_recipe",
  ]);
  const recipe = 'example-org/submit/linux@release/v1"#2';
  const accepted = applied({
    ...withAUR,
    linux_packages_submit_recipe: recipe,
  });
  const smoke = workflow(accepted, "smoke").jobs["linux-dry-run"];
  const publish = workflow(accepted, "publish-linux-packages").jobs.submit;
  assert.equal(step(smoke, "Dry-run the submit action").uses, recipe);
  assert.equal(step(publish, "Submit the release files").uses, recipe);
});

test("the dry run can refuse and the publishing job retries the same submission", () => {
  const { run, execute } = dockerFixture();
  const publisher = workflow(run, "publish-linux-packages").jobs.submit;
  const guard = step(publisher, "Check the submit action's secrets");
  const submit = step(publisher, "Submit the release files");
  const waiter = step(
    publisher,
    "Wait until the repositories serve the release",
  );
  assert.ok(publisher.steps.indexOf(guard) < publisher.steps.indexOf(submit));
  assert.ok(publisher.steps.indexOf(submit) < publisher.steps.indexOf(waiter));
  assert.match(waiter.run, /wait\.sh/);
  assert.deepEqual(guard.env, {
    MISSING_PUBLISHER_KEY: "${{ secrets.PUBLISHER_KEY == '' }}",
    MISSING_PUBLISHER_TOKEN: "${{ secrets.PUBLISHER_TOKEN == '' }}",
  });
  const missing = runBash(run, guard.run, {
    MISSING_PUBLISHER_KEY: "false",
    MISSING_PUBLISHER_TOKEN: "true",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /submit secret PUBLISHER_TOKEN is empty/);
  const ready = runBash(run, guard.run, {
    MISSING_PUBLISHER_KEY: "false",
    MISSING_PUBLISHER_TOKEN: "false",
  });
  assert.equal(ready.status, 0, ready.stderr);

  const recipe = yaml(
    fixturePath("intentional-actions/submit-packages/action.yml"),
  ).runs.steps[0];
  const files = join(run.root, "staged");
  mkdirSync(files);
  writeFileSync(join(files, "toha.deb"), "the staged package");
  writeFileSync(join(files, "SHA256SUMS"), "the list of all staged files");
  const log = join(run.root, "submissions");
  const env = {
    SUBMISSIONS: log,
    VERSION: "0.6.2",
    TAG: "intentional@0.6.2",
    FILES: files,
    CONSUMER_PATH: JSON.stringify(
      run.read(".github/intentional/plan.json").targets["linux-packages"]
        .consumer_path,
    ),
  };
  const smoke = workflow(run, "smoke").jobs["linux-dry-run"];
  const dryRun = step(smoke, "Dry-run the submit action").with["dry-run"];
  const refusal = runBash(run, recipe.run, {
    ...env,
    DRY_RUN: dryRun,
    REFUSE_DRY_RUN: "yes",
  });
  assert.equal(refusal.status, 1);
  assert.match(
    refusal.stdout,
    /publisher does not accept packages from this repository/,
  );
  const accepted = runBash(run, recipe.run, { ...env, DRY_RUN: dryRun });
  assert.equal(accepted.status, 0, accepted.stderr);
  writeFileSync(log, "");
  const waitScript = join(run.target, scriptPath("wait.sh"));
  writeFileSync(
    waitScript,
    readFileSync(waitScript, "utf8").replace(
      /^wait_seconds=600$/m,
      "wait_seconds=2",
    ),
  );
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runBash(run, recipe.run, {
      ...env,
      DRY_RUN: submit.with["dry-run"],
    });
    assert.equal(result.status, 0, result.stderr);
    const wait = execute(
      "wait.sh",
      [env.VERSION, files],
      attempt === 0 ? "not-served" : "served",
    );
    assert.equal(wait.status, attempt === 0 ? 1 : 0, wait.text);
  }
  const contents = readFileSync(log, "utf8");
  assert.match(contents, /false\n0\.6\.2\nintentional@0\.6\.2/);
  assert.equal(
    contents.slice(0, contents.length / 2),
    contents.slice(contents.length / 2),
  );
});

// What install.sh ran in its test systems, in order.
const phases = (calls) =>
  calls.flatMap((call) => {
    if (call.includes("--detach")) return ["fresh system"];
    if (call.includes("-c")) return ["command"];
    const script = call.indexOf("/chain/install-in-system.sh");
    return script === -1 ? [] : [call[script + 1]];
  });

const dockerFixture = () => {
  const run = applied(withAUR);
  const bin = join(run.root, "bin");
  const log = join(run.root, "docker-log");
  mkdirSync(bin);
  cpSync(fixturePath("linux-docker.mjs"), join(bin, "docker"));
  const execute = (script, args, scenario) => {
    writeFileSync(log, "");
    const result = spawnSync("bash", [scriptPath(script), ...args], {
      cwd: run.target,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        DOCKER_LOG: log,
        LINUX_SCENARIO: scenario,
      },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    return { ...result, calls, text: result.stdout + result.stderr };
  };
  return { run, execute };
};

test("the smoke test distinguishes a repair, a first release and an unreadable repository", () => {
  const { run, execute } = dockerFixture();
  const install = (scenario) =>
    execute(
      "install.sh",
      [
        "smoke",
        "rpm",
        "amd64",
        "0.6.2",
        run.root,
        '["toha printf \\"%s\\" \\"$PACKAGE\\"; toha --version"]',
      ],
      scenario,
    );
  for (const scenario of ["upgrade", "fallback"]) {
    const result = install(scenario);
    assert.equal(result.status, 0, result.text);
    const previousTries =
      scenario === "fallback"
        ? ["fresh system", "previous", "fresh system", "previous"]
        : ["fresh system", "previous"];
    assert.deepEqual(phases(result.calls), [
      ...["fresh system", "staged", "command"],
      ...previousTries,
      ...["staged", "command"],
    ]);
    assert.match(result.text, /Upgrade test passed for toha \(rpm, amd64\)/);
    const testCommand = result.calls.filter((call) => call.includes("-c"));
    assert.equal(testCommand.length, 2);
    assert.ok(
      testCommand.every((call) =>
        call.includes('printf "%s" "$PACKAGE"; toha --version'),
      ),
    );
    const previous = result.calls.filter((call) => call.includes("previous"));
    assert.equal(previous.length, scenario === "fallback" ? 2 : 1);
    if (scenario === "fallback") {
      assert.match(result.stderr, /old package conflicts/);
      assert.match(result.stdout, /Trying the smaller system/);
      assert.match(previous[1][1], /-small$/);
    }
  }
  for (const [scenario, message] of [
    ["empty", /No version to upgrade from.*lists no eligible package/],
    ["broken", /No version to upgrade from.*did not install on either system/],
  ]) {
    const result = install(scenario);
    assert.equal(result.status, 0, result.text);
    assert.match(result.text, message);
    assert.equal(result.calls.filter((call) => call.includes("-c")).length, 1);
  }
  for (const [scenario, message] of [
    ["unreadable", /Could not read the repository for toha \(rpm, amd64\)/],
    ["newer", /Failed testing toha \(rpm, amd64\).*lists a newer version/],
    [
      "conflict",
      /Failed testing toha \(rpm, amd64\).*package conflicts with the base system/s,
    ],
    [
      "command-fails",
      /Failed testing toha \(rpm, amd64\).*owner command failed/s,
    ],
  ]) {
    const result = install(scenario);
    assert.notEqual(result.status, 0);
    assert.match(result.text, message);
    if (scenario === "newer") {
      assert.doesNotMatch(result.text, /Trying the smaller system/);
    }
    if (scenario === "conflict") {
      assert.ok(
        result.calls.every((call) => !call.includes("previous")),
        "a failed clean install stops before trying the upgrade",
      );
    }
    assert.ok(result.calls.at(-1)[0] === "rm", "remove the failed container");
  }
});

test("served installs by name, then upgrades by name from the earlier version", () => {
  const { run, execute } = dockerFixture();
  for (const format of ["deb", "rpm"]) {
    const result = execute(
      "install.sh",
      ["served", format, "amd64", "0.6.2", run.root, '["toha toha --version"]'],
      "upgrade",
    );
    assert.equal(result.status, 0, result.text);
    assert.deepEqual(phases(result.calls), [
      "fresh system",
      "served",
      "command",
      "fresh system",
      "previous",
      "upgrade",
      "command",
    ]);
  }
});

// Runs a script of the test systems with their package managers simulated,
// except dpkg, whose version comparison is real.
const systemFixture = () => {
  const run = applied(withAUR);
  const bin = join(run.root, "bin");
  const log = join(run.root, "installs");
  mkdirSync(bin);
  const programs = {
    bash: "echo publisher",
    "apt-cache":
      'for version in $SERVED; do echo "toha | $version | https://packages.example.test/apt"; done',
    rm: 'echo "rm $*" >>"$INSTALLS"',
    "apt-get": [
      "if [[ $1 == --print-uris ]]; then",
      "  echo \"'https://packages.example.test/apt/toha.deb' toha_1.deb 1\"",
      "else",
      '  echo "apt-get $*" >>"$INSTALLS"',
      "fi",
    ].join("\n"),
    dnf: [
      'if [[ "$*" == *repoquery* ]]; then',
      "  for version in $SERVED; do",
      '    [[ "$*" == *"--whatprovides toha < 0:$version-1" ]] || echo "toha $version-1"',
      "  done",
      "  exit",
      "fi",
      'echo "dnf $*" >>"$INSTALLS"',
    ].join("\n"),
    rpm: [
      'newest="$(printf "%s\\n" "$FIRST" "${SECOND#0:}" | sort -V | tail -n 1)"',
      '[[ "$FIRST" != "${SECOND#0:}" && "$newest" == "$FIRST" ]] && echo true || echo false',
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return (script, args, served = "") => {
    writeFileSync(log, "");
    const result = spawnSync("/bin/bash", [scriptPath(script), ...args], {
      cwd: run.target,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        INSTALLS: log,
        SERVED: served,
      },
    });
    return { ...result, installs: readFileSync(log, "utf8") };
  };
};

test("the smoke test refuses a release older than the version the repository lists", () => {
  const execute = systemFixture();
  for (const [format, full] of [
    ["deb", "0.6.2"],
    ["rpm", "0:0.6.2-1"],
  ]) {
    const previous = (served) =>
      execute(
        "install-in-system.sh",
        [
          ...["previous", format, "amd64", "toha", full, "smoke"],
          "https://packages.example.test/apt",
        ],
        served,
      );
    for (const served of ["0.6.1", "0.6.2"]) {
      const result = previous(served);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.installs, new RegExp(`install .*toha[-=]${served}`));
    }
    const newer = previous("0.6.3");
    assert.equal(newer.status, 12, newer.stderr);
    assert.match(newer.stderr, /toha 0\.6\.3\S* is newer than the staged/);
    assert.doesNotMatch(newer.installs, / install /);
  }
});

test("the upgrade after publishing starts from the newest earlier version", () => {
  const execute = systemFixture();
  for (const [format, full] of [
    ["deb", "0.6.2"],
    ["rpm", "0:0.6.2-1"],
  ]) {
    const previous = (served) =>
      execute(
        "install-in-system.sh",
        [
          ...["previous", format, "amd64", "toha", full, "served"],
          "https://packages.example.test/apt",
        ],
        served,
      );
    const earlier = previous("0.6.0 0.6.1 0.6.2");
    assert.equal(earlier.status, 0, earlier.stderr);
    assert.match(earlier.installs, /install .*toha[-=]0\.6\.1/);
    const none = previous("0.6.2");
    assert.equal(none.status, 10, none.stderr);
    assert.doesNotMatch(none.installs, / install .*toha/);
  }
});

test("a staged package installs from its file, with the package repository gone for APT", () => {
  const execute = systemFixture();
  const staged = (format) =>
    execute("install-in-system.sh", [
      ...["staged", format, "amd64", "toha", "0.6.2", `/staged/toha.${format}`],
    ]);
  const deb = staged("deb");
  assert.equal(deb.status, 0, deb.stderr);
  assert.deepEqual(deb.installs.trim().split("\n"), [
    "rm -f /etc/apt/sources.list.d/intentional.sources",
    "apt-get -o APT::Update::Error-Mode=any update",
    "apt-get -y install /staged/toha.deb",
  ]);
  const rpmFile = staged("rpm");
  assert.equal(rpmFile.status, 0, rpmFile.stderr);
  assert.equal(
    rpmFile.installs.trim(),
    "dnf --assumeyes install /staged/toha.rpm",
  );
});

test("a download refreshes the index and names its architecture and version", () => {
  const execute = systemFixture();
  for (const [arch, native] of [
    ["amd64", "x86_64"],
    ["arm64", "aarch64"],
  ]) {
    const rpmFile = execute("download-in-system.sh", [
      ...["rpm", arch, "toha", "0:0.6.2-1"],
      "https://packages.example.test/app.repo",
    ]);
    assert.equal(rpmFile.status, 0, rpmFile.stderr);
    for (const expected of [
      " --refresh ",
      ` --forcearch=${native} `,
      ` download --arch=${native} --arch=noarch toha-0:0.6.2-1`,
    ]) {
      assert.ok(rpmFile.installs.includes(expected), rpmFile.installs);
    }
    const deb = execute("download-in-system.sh", [
      ...["deb", arch, "toha", "0.6.2"],
      "https://packages.example.test/apt",
    ]);
    assert.equal(deb.status, 0, deb.stderr);
    const calls = deb.installs.trim().split("\n");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.ok(
        call.includes(
          `-o APT::Architecture=${arch} -o APT::Architectures=${arch} `,
        ),
        call,
      );
    }
    assert.match(calls[0], / update$/);
    assert.match(calls[1], / download toha=0\.6\.2$/);
  }
});

test("the package repository keeps its signature check, and a .repo file defines one repository", () => {
  const run = applied(withAUR);
  const root = join(run.root, "system");
  const bin = join(run.root, "bin");
  for (const folder of [bin, join(root, "tmp")]) {
    mkdirSync(folder, { recursive: true });
  }
  for (const folder of ["apt/sources.list.d", "yum.repos.d"]) {
    mkdirSync(join(root, "etc", folder), { recursive: true });
  }
  const script = join(run.target, scriptPath("repository.sh"));
  writeFileSync(
    script,
    readFileSync(script, "utf8").replace(/\/(etc|tmp)\//g, `${root}/$1/`),
  );
  writeFileSync(
    join(bin, "curl"),
    '#!/bin/bash\nwhile [[ $1 != --output ]]; do shift; done\nprintf "%b" "$SERVED" >"$2"\n',
    { mode: 0o755 },
  );
  const configure = (served, args) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        SERVED: served,
      },
    });
  for (const [key, extension] of [
    ["-----BEGIN PGP PUBLIC KEY BLOCK-----\\n", "asc"],
    ["binary key", "gpg"],
  ]) {
    const deb = configure(key, [
      ...["deb", "https://packages.example.test/apt", "stable", "main"],
      "https://packages.example.test/key",
    ]);
    assert.equal(deb.status, 0, deb.stderr);
    const keyring = join(root, `etc/apt/keyrings/intentional.${extension}`);
    assert.ok(readFileSync(keyring, "utf8").length > 0);
    assert.equal(
      readFileSync(
        join(root, "etc/apt/sources.list.d/intentional.sources"),
        "utf8",
      ),
      `Types: deb\nURIs: https://packages.example.test/apt\nSuites: stable\nComponents: main\nSigned-By: ${keyring}\n`,
    );
  }
  const repo = ["rpm", "https://packages.example.test/app.repo"];
  const one = configure("[app]\\ngpgcheck=1\\n", repo);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout, "app\n");
  assert.equal(
    readFileSync(join(root, "etc/yum.repos.d/intentional.repo"), "utf8"),
    "[app]\ngpgcheck=1\n",
  );
  const several = configure("[app]\\n[app-source]\\n", repo);
  assert.equal(several.status, 1);
  assert.match(several.stderr, /Expected one RPM repository/);
});

test("the published AUR package is built and installed, then tested", () => {
  const { run, execute } = dockerFixture();
  const result = execute(
    "served-aur.sh",
    ["0.6.2", run.root, '["toha-bin toha --version"]'],
    "served",
  );
  assert.equal(result.status, 0, result.text);
  const [build, command] = result.calls
    .filter((call) => call[0] === "exec")
    .slice(-2);
  assert.deepEqual(build.slice(-6), [
    ...["bash", "/chain/aur.sh", "install", "toha-bin", "0.6.2", "amd64"],
  ]);
  assert.ok(build.join(" ").includes("--user builder"));
  assert.equal(command.at(-1), "toha --version");
});

test("the setup list names only the package formats the repository publishes", () => {
  for (const [repositories, files] of [
    [apt, /stage the \.deb files/],
    [rpm, /stage the \.rpm files/],
    [{ ...apt, ...rpm }, /stage the \.deb and \.rpm files/],
  ]) {
    const { result } = applied({ ...answers, ...repositories });
    assert.ok(setupList(result).some((line) => files.test(line)));
  }
});

test("the rehearsal leaves Linux packages out of a prerelease", () => {
  const run = applied(withAUR);
  const { jobs } = workflow(run, "rehearse");
  assert.equal(
    jobs["linux-install"].if,
    "needs.version.outputs.linux-matrix != ''",
  );
  const output = join(run.root, "outputs");
  for (const [version, tested] of [
    ["0.6.2", true],
    ["0.6.2+build-1", true],
    ["0.6.2-beta.1", false],
  ]) {
    writeFileSync(output, "");
    const result = runBash(
      run,
      step(jobs.version, "Read the Linux packages plan").run,
      { GITHUB_OUTPUT: output, VERSION: version },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(/^matrix=/m.test(readFileSync(output, "utf8")), tested);
  }
});

test("the wait checks each architecture's downloads and names everything still missing", () => {
  const { run, execute } = dockerFixture();
  const script = join(run.target, scriptPath("wait.sh"));
  const original = readFileSync(script, "utf8");
  assert.match(original, /^wait_seconds=600$/m);
  assert.match(original, /^interval=10$/m);
  writeFileSync(
    script,
    original.replace(/^wait_seconds=600$/m, "wait_seconds=2"),
  );
  const probe = (scenario) => execute("wait.sh", ["0.6.2", run.root], scenario);
  const accepted = probe("served");
  assert.equal(accepted.status, 0, accepted.text);
  const refused = probe("not-served");
  assert.equal(refused.status, 1, refused.text);
  for (const arch of ["amd64", "arm64"]) {
    for (const [format, address] of [
      ["deb", "https://repo.wyrd.foo/apt"],
      ["rpm", "https://repo.wyrd.foo/wyrd.repo"],
      ["AUR", "https://aur.archlinux.org/toha-bin.git"],
    ]) {
      const label = `${format === "AUR" ? "toha-bin" : "toha"} 0.6.2 (${format}, ${arch}) from ${address}`;
      assert.ok(accepted.stdout.includes(`${label} downloads.`));
      assert.ok(
        refused.stderr.includes(`${label} did not download within 2s.`),
      );
    }
  }
  assert.match(refused.stderr, /Version 0.6.2 is missing/);
  writeFileSync(
    script,
    original
      .replace(/^wait_seconds=600$/m, "wait_seconds=5")
      .replace(/^interval=10$/m, "interval=1"),
  );
  const delayed = probe("delayed");
  assert.equal(delayed.status, 0, delayed.text);
  const attempts = delayed.calls.filter((call) =>
    call.some((argument) =>
      ["/chain/download-in-system.sh", "/chain/aur.sh"].includes(argument),
    ),
  );
  assert.equal(attempts.length, 7);
  assert.equal(
    attempts.filter((call) => call.includes("deb") && call.includes("arm64"))
      .length,
    2,
  );
  const planPath = ".github/intentional/plan.json";
  const plan = run.read(planPath);
  const path = plan.targets["linux-packages"].consumer_path;
  delete path.rpm;
  delete path.aur;
  path.architectures = ["amd64"];
  writeFileSync(join(run.target, planPath), JSON.stringify(plan));
  writeFileSync(
    script,
    original
      .replace(/^wait_seconds=600$/m, "wait_seconds=3")
      .replace(/^interval=10$/m, "interval=1"),
  );
  const cutOff = probe("final-attempt-cut-off");
  assert.equal(cutOff.status, 1, cutOff.text);
  assert.match(cutOff.stderr, /Version 0.6.2 is missing/);
  assert.doesNotMatch(cutOff.stderr, /Refreshing the index/);
});

test("served refuses a different installed version or source for either format", () => {
  const run = applied(withAUR);
  const bin = join(run.root, "bin");
  mkdirSync(bin);
  const programs = {
    bash: '[[ "$1" == /chain/repository.sh ]] || exit 77\n[[ "$2" != rpm ]] || echo publisher',
    "apt-get":
      'if [[ "$1" == --print-uris ]]; then printf "\\047%s\\047 toha_0.6.2_amd64.deb 1 SHA256:abc\\n" "$SOURCE"; fi',
    "dpkg-query": 'echo "$INSTALLED"',
    dnf: 'if [[ "$*" == *"repoquery --installed"* ]]; then echo "$SOURCE"; fi',
    rpm: 'echo "$INSTALLED"',
  };
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, {
      mode: 0o755,
    });
  }
  const serve = (format, installed, source) =>
    spawnSync(
      "/bin/bash",
      [
        scriptPath("install-in-system.sh"),
        "served",
        format,
        "amd64",
        "toha",
        format === "deb" ? "0.6.2" : "0:0.6.2-1",
        "https://packages.example.test/apt",
      ],
      {
        cwd: run.target,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          INSTALLED: installed,
          SOURCE: source,
        },
      },
    );
  for (const [format, expected, version, goodSource, wrongSource] of [
    [
      "deb",
      "0.6.2",
      "0.6.1",
      "https://packages.example.test/apt/pool/toha.deb",
      "https://distribution.example.test/pool/toha.deb",
    ],
    ["rpm", "0:0.6.2-1", "0:0.6.1-1", "publisher", "fedora"],
  ]) {
    const good = serve(format, expected, goodSource);
    assert.equal(good.status, 0, good.stderr);
    const wrongVersion = serve(format, version, goodSource);
    assert.equal(wrongVersion.status, 1);
    assert.ok(
      wrongVersion.stderr.includes(
        `Installed toha ${version} from ${goodSource}`,
      ),
    );
    const wrongOrigin = serve(format, expected, wrongSource);
    assert.equal(wrongOrigin.status, 1);
    assert.ok(
      wrongOrigin.stderr.includes(
        `Installed toha ${expected} from ${wrongSource}`,
      ),
    );
  }
});

test("the Linux publisher downloads every release file and refuses changed staged bytes", () => {
  const run = applied(withAUR);
  const publisher = workflow(run, "publish-linux-packages").jobs.download;
  const download = step(publisher, "Download the public release files");
  const bin = join(run.root, "bin");
  mkdirSync(bin);
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const packageFile = "package.deb";
  const archive = "archive.tar.gz";
  const contents = {
    [packageFile]: "package",
    [archive]: "archive for AUR",
  };
  contents.SHA256SUMS = Object.entries(contents)
    .map(([name, text]) => `${hash(text)}  ${name}\n`)
    .join("");
  const assets = Object.entries(contents).map(([name, text], index) => ({
    id: index + 10,
    name,
    state: "uploaded",
    digest: `sha256:${hash(text)}`,
  }));
  for (const { id, name } of assets)
    writeFileSync(join(run.root, String(id)), contents[name]);
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      "case $* in",
      '  *"releases?per_page=100") echo \'[{"tag_name":"intentional@0.6.2","id":1,"draft":false}]\' ;;',
      '  *"releases/1/assets?per_page=100") printf "%s\\n" "$ASSETS" ;;',
      '  *"releases/assets/"*) cat "$FIXTURE/$(basename "$*")" ;;',
      "  *) exit 77 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const staged = (changed) =>
    JSON.stringify({
      targets: {
        "github-release": {
          files: Object.entries(contents).map(([name, text]) => ({
            name,
            sha256: hash(
              changed && name === archive ? "original archive" : text,
            ),
          })),
        },
      },
    });
  const execute = (changed) =>
    runBash(run, download.run, {
      ASSETS: JSON.stringify(assets),
      FIXTURE: run.root,
      GITHUB_REPOSITORY: "example/repo",
      GITHUB_OUTPUT: join(run.root, "outputs"),
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: run.root,
      STAGED: staged(changed),
      TAG: "intentional@0.6.2",
      TARGETS: '["github-release","linux-packages"]',
      VERSIONS: '{"intentional":"0.6.2"}',
    });
  const verified = execute(false);
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  for (const [name, text] of Object.entries(contents)) {
    assert.equal(
      readFileSync(join(run.root, "staged/github-release", name), "utf8"),
      text,
    );
  }
  const changed = execute(true);
  assert.equal(changed.status, 1);
  assert.match(
    changed.stdout,
    /archive\.tar\.gz on the draft has the digest .* not .* which the build staged/,
  );
});

test("AUR verifies the requested source architecture and the recipe and installed versions", () => {
  const run = applied(withAUR);
  const bin = join(run.root, "bin");
  mkdirSync(bin);
  const commands = {
    git: 'mkdir "$6"',
    sed: 'printf "%s\\n" "$1"',
    makepkg: [
      'if [[ "$3" == --printsrcinfo ]]; then echo "pkgver = $RECIPE_VERSION";',
      'elif [[ "$3" == --verifysource ]]; then grep -F "$SOURCE_ARCH" "$2";',
      'elif [[ "$*" == *--install* ]]; then echo "$LC_ALL $INSTALL_OUTPUT" >&2; exit "$INSTALL_STATUS"; fi',
    ].join("\n"),
    pacman: 'printf "%s\\n" "$INSTALLED_AUR"',
  };
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  const runAUR = (mode, overrides) =>
    runBash(run, `bash ${scriptPath("aur.sh")} ${mode} toha-bin 0.6.2 arm64`, {
      PATH: `${bin}:${process.env.PATH}`,
      RECIPE_VERSION: "0.6.2",
      INSTALLED_AUR: "toha-bin 2:0.6.2-4",
      SOURCE_ARCH: "aarch64",
      INSTALL_OUTPUT: "",
      INSTALL_STATUS: "0",
      ...overrides,
    });
  const sources = runAUR("sources");
  assert.equal(sources.status, 0, sources.stderr);
  assert.match(sources.stdout, /CARCH='aarch64'/);
  const staleRecipe = runAUR("sources", { RECIPE_VERSION: "0.6.1" });
  assert.equal(staleRecipe.status, 1);
  assert.match(
    staleRecipe.stderr,
    /AUR recipe toha-bin has pkgver 0\.6\.1, expected 0\.6\.2/,
  );
  const installed = runAUR("install");
  assert.equal(installed.status, 0, installed.stderr);
  const failedInstall = runAUR("install", { INSTALL_STATUS: "1" });
  assert.equal(failedInstall.status, 1);
  // The C locale cannot extract an archive that holds a non-ASCII file name.
  assert.match(installed.stdout, /^C\.UTF-8 $/m);
  for (const message of [
    "error: command failed to execute correctly",
    "error: command terminated by signal 9: Killed",
  ]) {
    const failedScript = runAUR("install", { INSTALL_OUTPUT: message });
    assert.equal(failedScript.status, 1, message);
    assert.match(
      failedScript.stderr,
      /An install script failed while pacman installed toha-bin/,
    );
  }
  const staleInstall = runAUR("install", { INSTALLED_AUR: "toha-bin 0.6.1-4" });
  assert.equal(staleInstall.status, 1);
  assert.match(
    staleInstall.stderr,
    /pacman installed toha-bin 0\.6\.1-4, expected toha-bin at pkgver 0\.6\.2/,
  );
  const wrongPackage = runAUR("install", {
    INSTALLED_AUR: "elsewhere 0.6.2-4",
  });
  assert.equal(wrongPackage.status, 1);
  assert.match(
    wrongPackage.stderr,
    /pacman installed elsewhere 0\.6\.2-4, expected toha-bin at pkgver 0\.6\.2/,
  );
});
