import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applied,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
  validator,
} from "./fixtures/release-chain/render.mjs";

const answers = { release_model: intentionalModel, ...intentionalAnswers };
const readWorkflow = (rendered, workflow) => {
  const parsed = spawnSync(
    "yq",
    [
      "--output-format=json",
      ".",
      join(rendered.target, `.github/workflows/${workflow}.yml`),
    ],
    { encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
};

test("only the verified draft downloader holds a write token", () => {
  const { jobs } = readWorkflow(applied(answers), "smoke");
  assert.equal(jobs.download.permissions.contents, "write");
  const isVerify = ({ uses }) => uses?.endsWith("/intentional-release/verify");
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job.steps.findIndex(isVerify), 1, name);
    assert.equal(job.permissions["id-token"], "write", name);
    assert.equal(job.steps[0].with["persist-credentials"], false, name);
    if (name !== "download") {
      assert.equal(job.permissions.contents, "read", name);
    }
  }
  assert.equal(
    jobs.download.steps.find(
      ({ name }) => name === "Download files from the draft",
    ).env.TAG,
    `\${{ steps.describe.outputs.staging-tag }}`,
  );
  const upload = jobs.download.steps.find(({ uses }) =>
    uses?.startsWith("actions/upload-artifact@"),
  );
  for (const name of ["binaries", "crates", "npm", "homebrew"]) {
    const download = jobs[name].steps.find(({ uses }) =>
      uses?.startsWith("actions/download-artifact@"),
    );
    assert.equal(download.with.name, upload.with.name, name);
    assert.equal(download.if, "steps.verify.outputs.answer == 'run'", name);
  }
});

test("the build and smoke runner answer round-trips through both workflows", () => {
  // Generate labels using letters, digits, shell-safe punctuation and YAML
  // scalars that would have other types if rendered without quotes.
  const labels = [
    "on",
    "true",
    "null",
    "007",
    "0.5",
    "macos-15",
    "ubuntu-24.04-arm",
    "windows_1",
    "A".repeat(48),
  ];
  const builds = labels.map((label, index) => {
    const smoke = labels[(index + 1) % labels.length];
    return index % 2 === 0
      ? `build.${index} ${label}`
      : `build.${index} ${label} ${smoke}`;
  });
  const rendered = applied({ ...answers, github_release_builds: builds });
  const release = readWorkflow(rendered, "release").jobs.build.strategy.matrix
    .include;
  const smoke = readWorkflow(rendered, "smoke").jobs.binaries.strategy.matrix
    .include;
  assert.deepEqual(
    release.map(({ name, runner }) => `${name} ${runner}`),
    builds.map((entry) => entry.split(" ").slice(0, 2).join(" ")),
  );
  assert.deepEqual(
    smoke.map(({ target, runner }) => `${target} ${runner}`),
    builds.map((entry) => {
      const fields = entry.split(" ");
      return `${fields[0]} ${fields.at(-1)}`;
    }),
  );
  const invalid = render({
    ...answers,
    github_release_builds: ["build ubuntu-latest ubuntu-24.04-arm extra"],
  });
  assert.equal(invalid.exit, 4);
  assert.ok(invalid.result.errors.github_release_builds);
});

test("npm downloaders receive the staged file convention only when selected", () => {
  const guidance = /Have each npm installer honour INTENTIONAL_RELEASE_FILES/;
  const token = `\${{ runner.temp }}/staged/github-release`;
  for (const fromRelease of [true, false]) {
    const rendered = applied({
      ...answers,
      npm_from_release: fromRelease,
      npm_stand_in: true,
    });
    const { npm } = readWorkflow(rendered, "smoke").jobs;
    const install = npm.steps.find(
      ({ name }) => name === "Install and test the staged npm tarballs",
    );
    assert.equal(
      install.env.INTENTIONAL_RELEASE_FILES,
      fromRelease ? token : undefined,
    );
    assert.match(install.env.VERDACCIO_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal(
      setupList(rendered.result).some((line) => guidance.test(line)),
      fromRelease,
    );
  }
});

const step = (script, cwd, env) => {
  const directory = mkdtempSync(join(scratch, "smoke-output-"));
  const output = join(directory, "result");
  const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", script], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  return {
    status,
    stdout,
    stderr,
    outputs:
      status === 0
        ? Object.fromEntries(
            readFileSync(output, "utf8")
              .trim()
              .split("\n")
              .map((line) => {
                const delimiter = line.indexOf("=");
                return [line.slice(0, delimiter), line.slice(delimiter + 1)];
              }),
          )
        : {},
  };
};

test("file selection uses the target unit's version and requires the named step", () => {
  const rendered = applied(answers);
  const { jobs } = readWorkflow(rendered, "smoke");
  const script = jobs.download.steps.find(({ id }) => id === "select").run;
  const env = {
    VERSIONS: '{"intentional":"1.2.3","intentional-docs":"12.0.0"}',
    TARGETS: '["github-release","crates-io","npm","homebrew"]',
  };
  const expected = [
    ["github-release", [], true],
    [
      "crates-io",
      ["intentional-core-1.2.3.crate", "intentional-cli-1.2.3.crate"],
      false,
    ],
    ["npm", ["wyrd-company-intentional-1.2.3.tgz"], true],
    ["homebrew", ["intentional.rb"], true],
  ];
  for (const [target, files, archives] of expected) {
    const run = step(script, rendered.target, {
      ...env,
      STEP: `smoked:${target}`,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(run.outputs, {
      target,
      version: "1.2.3",
      files: JSON.stringify(files),
      archives: String(archives),
    });
  }
  for (const STEP of ["smoked:other", "built", "npm"]) {
    const run = step(script, rendered.target, { ...env, STEP });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /No smoke test for/);
  }
});

test("a passing working job is required for a successful report", () => {
  const rendered = applied(answers);
  const { report } = readWorkflow(rendered, "smoke").jobs;
  const script = report.steps.find(({ id }) => id === "event").run;
  const validateEvent = validator("event");
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const run = step(script, rendered.target, {
      DOWNLOAD: "success",
      RESULTS: JSON.stringify([
        "success",
        "skipped",
        result,
        "skipped",
        "skipped",
      ]),
    });
    assert.equal(run.status, 0, run.stderr);
    validateEvent({
      type: run.outputs.type,
      release: "1.2.3",
      step: "smoked:npm",
      body: JSON.parse(run.outputs.body),
    });
    assert.deepEqual(
      run.outputs,
      result === "success"
        ? { type: "StepSucceeded", body: JSON.stringify({ result: {} }) }
        : {
            type: "StepFailed",
            body: JSON.stringify({ result: { job_result: result } }),
          },
    );
  }
});
