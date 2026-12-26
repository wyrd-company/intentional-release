import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import {
  applied,
  assertValidPlan,
  intentionalModel,
  render,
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
