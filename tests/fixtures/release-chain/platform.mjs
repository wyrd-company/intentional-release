// Answers and helpers the tests of the platform extensions share: runner
// selection, merge queues, Windows signing and tracing.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
} from "./render.mjs";

// Intentional's answers with every publish target.
export const everyTargetAnswers = {
  release_model: intentionalModel,
  ...intentionalAnswers,
  targets: [
    "github-release",
    "crates-io",
    "npm",
    "pypi",
    "nuget",
    "homebrew",
    "scoop",
    "winget",
    "chocolatey",
    "github-action-major-tag",
    "ghcr",
    "devcontainer-feature",
    "linux-packages",
  ],
  pypi_unit: "intentional",
  pypi_packages: ["sample-sdk"],
  nuget_unit: "intentional",
  nuget_packages: ["Community.NServiceBus.Transport.Nats"],
  scoop_bucket: "wyrd-company/scoop-tools",
  winget_package_identifier: "WyrdCompany.Intentional",
  chocolatey_packages: ["intentional intentional --version"],
  ghcr_unit: "intentional",
  ghcr_image: "wyrd-company/intentional",
  ghcr_from_npm: true,
  devcontainer_feature_unit: "intentional",
  devcontainer_feature_namespace: "wyrd-company/intentional-features",
  devcontainer_feature_id: "intentional",
  linux_packages: ["intentional intentional --version"],
  linux_packages_apt_source: "https://repo.example.com/apt stable main",
  linux_packages_apt_key: "https://repo.example.com/pubkey.asc",
  linux_packages_submit_recipe: "./.github/actions/submit-packages",
  linux_packages_secrets: "LINUX_PUBLISHER_KEY",
};

// Applies the template and parses every workflow it writes, by file name.
export const renderedWorkflows = (answers, options) => {
  const rendered = applied(answers, options);
  const folder = join(rendered.target, ".github/workflows");
  const files = readdirSync(folder).sort();
  // yq writes one line of JSON for each file, in order.
  const result = spawnSync("yq", ["-o=json", "-I=0", ".", ...files], {
    cwd: folder,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `yq: ${result.stderr}`);
  const parsed = result.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(parsed.length, files.length);
  rendered.workflows = Object.fromEntries(
    files.map((file, index) => [file, parsed[index]]),
  );
  return rendered;
};

// The jobs that run steps, as [file, job ID, job]. The other jobs call a
// workflow, whose own jobs are listed.
export const jobsWithSteps = ({ workflows }) =>
  Object.entries(workflows).flatMap(([file, { jobs }]) =>
    Object.entries(jobs)
      .filter(([, job]) => job.steps)
      .map(([id, job]) => [file, id, job]),
  );

// Puts the actions the workflows call beside them, for actionlint.
export const addRepositoryActions = ({ target }) => {
  for (const action of readdirSync(fixturePath("intentional-actions"))) {
    cpSync(
      fixturePath(`intentional-actions/${action}`),
      join(target, ".github/actions", action),
      { recursive: true },
    );
  }
};
