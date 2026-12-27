import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  actionlint,
  applied,
  assertValidPlan,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  assert.ifError(result.error);
  return result;
};

const runAsync = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

const readYaml = (path) => {
  const result = run("yq", ["-o=json", ".", path]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const pythonModel = () => {
  const model = structuredClone(intentionalModel);
  model.release_units.intentional.projections.push({
    adapter: "python",
    file: "pyproject.toml",
    workspace_file: "pyproject.toml",
    mode: "committed",
    generic: false,
    native_identity: "sample-sdk",
  });
  return model;
};

const makeDistFixture = (dir, { name, version, kind, requiresPython = "" }) => {
  const script = `
import io, os, sys, tarfile, zipfile
out_dir, name, version, kind, req_py = sys.argv[1:6]
norm_dist = name.replace("-", "_")
meta = f"Metadata-Version: 2.1\\nName: {name}\\nVersion: {version}\\n"
if req_py:
    meta += f"Requires-Python: {req_py}\\n"
if kind == "wheel":
    fname = f"{norm_dist}-{version}-py3-none-any.whl"
    path = os.path.join(out_dir, fname)
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr(f"{norm_dist}/__init__.py", f'__version__ = "{version}"\\n')
        zf.writestr(f"{norm_dist}-{version}.dist-info/METADATA", meta)
        zf.writestr(f"{norm_dist}-{version}.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
        zf.writestr(f"{norm_dist}-{version}.dist-info/RECORD", "")
    print(path)
elif kind == "sdist":
    fname = f"{norm_dist}-{version}.tar.gz"
    path = os.path.join(out_dir, fname)
    pyproject = (
        "[build-system]\\nrequires = []\\nbuild-backend = \\"backend\\"\\nbackend-path = [\\".\\"]\\n"
        f"[project]\\nname = \\"{name}\\"\\nversion = \\"{version}\\"\\n"
    )
    backend = (
        "import os, zipfile\\n"
        "def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):\\n"
        f"    fname = '{norm_dist}-{version}-py3-none-any.whl'\\n"
        "    with zipfile.ZipFile(os.path.join(wheel_directory, fname), 'w') as zf:\\n"
        f"        zf.writestr('{norm_dist}/__init__.py', '__version__ = \\"{version}\\"\\\\n')\\n"
        f"        zf.writestr('{norm_dist}-{version}.dist-info/METADATA', {meta!r})\\n"
        f"        zf.writestr('{norm_dist}-{version}.dist-info/WHEEL', 'Wheel-Version: 1.0\\\\nGenerator: test\\\\nRoot-Is-Purelib: true\\\\nTag: py3-none-any\\\\n')\\n"
        f"        zf.writestr('{norm_dist}-{version}.dist-info/RECORD', '')\\n"
        "    return fname\\n"
    )
    with tarfile.open(path, "w:gz") as tf:
        for rel, content in [
            (f"{norm_dist}-{version}/PKG-INFO", meta),
            (f"{norm_dist}-{version}/pyproject.toml", pyproject),
            (f"{norm_dist}-{version}/backend.py", backend),
        ]:
            data = content.encode("utf-8")
            info = tarfile.TarInfo(rel)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    print(path)
`;
  const res = run("python3", [
    "-c",
    script,
    dir,
    name,
    version,
    kind,
    requiresPython,
  ]);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
};

const makeStubTwine = (dir) => {
  const bin = join(dir, "stub-twine");
  writeFileSync(bin, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  return bin;
};

describe("PyPI release-chain template", () => {
  test("renders default pure-Python workflows, plan, and setup list", () => {
    const model = pythonModel();
    const rendered = applied({
      release_model: model,
      targets: ["pypi"],
      pypi_unit: "intentional",
      pypi_registry: "pypi",
      announce: false,
      ci_workflow: "CI",
    });
    actionlint(rendered.target);

    const plan = rendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(model.release_units));
    assert.deepEqual(plan.targets.pypi, {
      kind: "pypi",
      release_unit: "intentional",
      follows: [],
      consumer_path: {
        registry: "https://pypi.org",
        packages: ["sample-sdk"],
      },
    });
    assert.equal(plan.workflows["smoked:pypi"], "smoke.yml");
    assert.equal(plan.workflows["published:pypi"], "publish-pypi.yml");

    const publishWf = readYaml(
      join(rendered.target, ".github/workflows/publish-pypi.yml"),
    );
    assert.equal(publishWf.jobs.publish.environment, undefined);
    const uploadStep = publishWf.jobs.publish.steps.find((s) =>
      s.uses?.startsWith("pypa/gh-action-pypi-publish@"),
    );
    assert.ok(
      uploadStep,
      "publish-pypi.yml invokes pypa/gh-action-pypi-publish",
    );
    assert.equal(uploadStep.with.attestations, false);
    assert.equal(uploadStep.with["verify-metadata"], true);
    assert.equal(uploadStep.with["skip-existing"], false);

    const smokeWf = readYaml(
      join(rendered.target, ".github/workflows/smoke.yml"),
    );
    assert.ok(smokeWf.jobs["pypi-sdist"]);
    assert.ok(smokeWf.jobs["pypi-wheel"]);
    assert.ok(smokeWf.jobs["pypi-coverage"]);
    assert.deepEqual(smokeWf.jobs["pypi-wheel"].strategy.matrix.include, [
      { runner: "ubuntu-latest", python: "3.13" },
    ]);

    const setup = setupList(rendered.result).join("\n");
    assert.match(setup, /publish-pypi\.yml/);
    assert.match(setup, /Pending Trusted Publisher/);
  });

  test("renders custom build legs, testpypi, github-environment binding, and service promote.yml", () => {
    const model = pythonModel();
    const envRendered = applied({
      release_model: model,
      targets: ["github-release", "pypi"],
      github_release_unit: "intentional",
      github_release_builds: ["linux-x86_64 ubuntu-latest"],
      github_release_recipe: "./.github/actions/build-release",
      github_release_smoke_recipe: "./.github/actions/smoke-release",
      github_release_rehearse: false,
      pypi_unit: "intentional",
      pypi_packages: ["sample-sdk"],
      pypi_registry: "testpypi",
      pypi_python_version: "3.12",
      pypi_build_recipe: "./.github/actions/build-pypi",
      pypi_builds: [
        "linux-x64 ubuntu-latest smoke-pythons=3.12,3.13",
        "linux-arm64 ubuntu-latest ubuntu-24.04-arm smoke-pythons=3.13",
      ],
      pypi_smoke_recipe: "./.github/actions/smoke-pypi",
      pypi_from_release: true,
      approval: true,
      approval_path: "github-environment",
      approval_environment: "production",
      announce: false,
      ci_workflow: "CI",
    });
    actionlint(envRendered.target);

    const plan = envRendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(model.release_units));
    assert.equal(
      plan.targets.pypi.consumer_path.registry,
      "https://test.pypi.org",
    );
    assert.deepEqual(plan.targets.pypi.follows, ["github-release"]);

    const publishWf = readYaml(
      join(envRendered.target, ".github/workflows/publish-pypi.yml"),
    );
    assert.equal(publishWf.jobs.publish.environment, "production");

    const smokeWf = readYaml(
      join(envRendered.target, ".github/workflows/smoke.yml"),
    );
    assert.deepEqual(smokeWf.jobs["pypi-wheel"].strategy.matrix.include, [
      { runner: "ubuntu-latest", python: "3.12" },
      { runner: "ubuntu-latest", python: "3.13" },
      { runner: "ubuntu-24.04-arm", python: "3.13" },
    ]);
    assert.ok(
      smokeWf.jobs["pypi-sdist"].steps.some(
        (s) => s.env?.INTENTIONAL_RELEASE_FILES,
      ),
    );
    assert.ok(
      smokeWf.jobs["pypi-wheel"].steps.some(
        (s) => s.env?.INTENTIONAL_RELEASE_FILES,
      ),
    );
    assert.ok(
      smokeWf.jobs["pypi-wheel-recipe"],
      "smoke.yml renders pypi-wheel-recipe when pypi_smoke_recipe is configured",
    );
    const covStep = smokeWf.jobs["pypi-coverage"].steps.find(
      (s) => s.id === "coverage",
    );
    assert.ok(covStep?.env?.EXPECTED_LEGS);

    const svcRendered = applied({
      release_model: model,
      targets: ["pypi"],
      pypi_unit: "intentional",
      pypi_packages: ["sample-sdk"],
      approval: true,
      approval_path: "service",
      announce: false,
      ci_workflow: "CI",
    });
    actionlint(svcRendered.target);
    const promoteWf = readYaml(
      join(svcRendered.target, ".github/workflows/promote.yml"),
    );
    assert.equal(
      promoteWf.jobs["publish-pypi"].uses,
      "./.github/workflows/publish-pypi.yml",
    );
    assert.deepEqual(promoteWf.jobs["publish-pypi"].permissions, {
      contents: "write",
      "id-token": "write",
    });
    const svcSetup = setupList(svcRendered.result).join("\n");
    assert.match(svcSetup, /publish-pypi\.yml/);
  });

  test("rejects PEP 503 duplicates, empty packages, duplicate build legs, and bad approval environments", () => {
    const model = pythonModel();
    const dup = render({
      release_model: model,
      targets: ["pypi"],
      pypi_unit: "intentional",
      pypi_packages: ["Sample-SDK", "sample_sdk"],
      announce: false,
      ci_workflow: "CI",
    });
    assert.notEqual(dup.result.status, "applied");
    assert.match(JSON.stringify(dup.result), /PEP 503/);

    const badEnv = render({
      release_model: model,
      targets: ["pypi"],
      pypi_unit: "intentional",
      pypi_packages: ["sample-sdk"],
      approval: true,
      approval_path: "github-environment",
      approval_environment: "prod,1",
      announce: false,
      ci_workflow: "CI",
    });
    assert.notEqual(badEnv.result.status, "applied");
    assert.match(
      JSON.stringify(badEnv.result),
      /PyPI trusted publishing refuses environment names/,
    );

    const dupLeg = render({
      release_model: model,
      targets: ["pypi"],
      pypi_unit: "intentional",
      pypi_packages: ["sample-sdk"],
      pypi_build_recipe: "./.github/actions/build-pypi",
      pypi_builds: ["linux ubuntu-latest", "linux ubuntu-24.04-arm"],
      announce: false,
      ci_workflow: "CI",
    });
    assert.notEqual(dupLeg.result.status, "applied");
    assert.match(JSON.stringify(dupLeg.result), /named more than once/);
  });
});

describe("PyPI build, smoke, and publish scripts", () => {
  const rendered = applied({
    release_model: pythonModel(),
    targets: ["pypi"],
    pypi_unit: "intentional",
    pypi_packages: ["sample-sdk"],
    announce: false,
    ci_workflow: "CI",
  });
  const pypiBuild = join(
    rendered.target,
    ".github/actions/intentional-release/builds/pypi.py",
  );
  const pypiSmoke = join(
    rendered.target,
    ".github/actions/intentional-release/download/smoke-pypi.py",
  );
  const pypiPublish = join(
    rendered.target,
    ".github/actions/intentional-release/publish/pypi.sh",
  );

  test("pypi.py converts SemVer to canonical PEP 440 and refuses unsupported channels", () => {
    for (const [semver, expected] of [
      ["1.2.3", "1.2.3"],
      ["1.2.3-alpha.1", "1.2.3a1"],
      ["1.2.3-beta.2", "1.2.3b2"],
      ["1.2.3-rc.3", "1.2.3rc3"],
      ["1.2.3-dev.4", "1.2.3.dev4"],
    ]) {
      const res = run("python3", [pypiBuild, "pep440", semver]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), expected);
    }
    for (const bad of ["1.2.3-next.1", "1.2.3+build.1", "1.2.3-canary.0"]) {
      const res = run("python3", [pypiBuild, "pep440", bad]);
      assert.notEqual(res.status, 0);
    }
  });

  test("pypi.py collect-and-validate enforces declared packages, version, symlinks, and require-both", () => {
    const work = mkdtempSync(join(scratch, "pypi-collect-"));
    const src = join(work, "src");
    const dest = join(work, "dest");
    mkdirSync(src);
    const twine = makeStubTwine(work);

    makeDistFixture(src, {
      name: "sample-sdk",
      version: "0.3.0a1",
      kind: "wheel",
    });
    makeDistFixture(src, {
      name: "sample-sdk",
      version: "0.3.0a1",
      kind: "sdist",
    });

    const okRes = run(
      "python3",
      [
        pypiBuild,
        "collect-and-validate",
        "0.3.0-alpha.1",
        '["sample-sdk"]',
        "true",
        dest,
        src,
      ],
      { env: { ...process.env, PYPI_TWINE_BIN: twine } },
    );
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    assert.deepEqual(readdirSync(dest).sort(), [
      "sample_sdk-0.3.0a1-py3-none-any.whl",
      "sample_sdk-0.3.0a1.tar.gz",
    ]);

    // Missing sdist fails on default build (require-both=true) but passes on custom (false).
    const wheelOnly = join(work, "wheel-only");
    mkdirSync(wheelOnly);
    makeDistFixture(wheelOnly, {
      name: "sample-sdk",
      version: "0.3.0",
      kind: "wheel",
    });
    const failBoth = run(
      "python3",
      [
        pypiBuild,
        "collect-and-validate",
        "0.3.0",
        '["sample-sdk"]',
        "true",
        join(work, "d1"),
        wheelOnly,
      ],
      { env: { ...process.env, PYPI_TWINE_BIN: twine } },
    );
    assert.notEqual(failBoth.status, 0);
    assert.match(failBoth.stdout, /missing: sdist/);

    const okCustom = run(
      "python3",
      [
        pypiBuild,
        "collect-and-validate",
        "0.3.0",
        '["sample-sdk"]',
        "false",
        join(work, "d2"),
        wheelOnly,
      ],
      { env: { ...process.env, PYPI_TWINE_BIN: twine } },
    );
    assert.equal(okCustom.status, 0, okCustom.stdout + okCustom.stderr);

    // Symlink rejected.
    const symDir = join(work, "sym");
    mkdirSync(symDir);
    symlinkSync(
      join(wheelOnly, "sample_sdk-0.3.0-py3-none-any.whl"),
      join(symDir, "sample_sdk-0.3.0-py3-none-any.whl"),
    );
    const failSym = run(
      "python3",
      [
        pypiBuild,
        "collect-and-validate",
        "0.3.0",
        '["sample-sdk"]',
        "false",
        join(work, "d3"),
        symDir,
      ],
      { env: { ...process.env, PYPI_TWINE_BIN: twine } },
    );
    assert.notEqual(failSym.status, 0);
    assert.match(failSym.stdout, /symlink/);
  });

  test("smoke-pypi.py matches pip Requires-Python on prerelease interpreters and enforces fail-closed wheel coverage", () => {
    const work = mkdtempSync(join(scratch, "pypi-smoke-"));
    const staged = join(work, "staged");
    mkdirSync(staged);

    // Build two universal wheels with Requires-Python boundaries from #224#issuecomment-8126457217.
    const ge315 = makeDistFixture(staged, {
      name: "pkg-ge315",
      version: "1.0.0",
      kind: "wheel",
      requiresPython: ">=3.15",
    });
    const ne315 = makeDistFixture(staged, {
      name: "pkg-ne315",
      version: "1.0.0",
      kind: "wheel",
      requiresPython: ">=3.14,!=3.15.0",
    });

    // Verify selector logic directly under uvx packaging with Python 3.15.0rc1 numeric version (3.15.0).
    const probe = run("uvx", [
      "--quiet",
      "--with",
      "packaging",
      "python3",
      "-c",
      `
import importlib.util, pathlib, sys
from packaging.tags import sys_tags
from packaging.version import Version

spec = importlib.util.spec_from_file_location("smoke_pypi", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

tags = set(sys_tags())
v = Version("3.15.0")  # numeric major.minor.micro of 3.15.0rc1
assert mod.wheel_is_compatible(pathlib.Path(sys.argv[2]), tags, v) is True, ">=3.15 must match 3.15.0rc1"
assert mod.wheel_is_compatible(pathlib.Path(sys.argv[3]), tags, v) is False, ">=3.14,!=3.15.0 must reject 3.15.0rc1"
print("PRERELEASE_SELECTOR_OK")
`,
      pypiSmoke,
      ge315,
      ne315,
    ]);
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.match(probe.stdout, /PRERELEASE_SELECTOR_OK/);

    // Coverage: untested wheel matching configured runner platform fails closed;
    // untested wheel for unconfigured cross-compiled platform warns and passes.
    const covWork = mkdtempSync(join(scratch, "pypi-cov-"));
    const covStaged = join(covWork, "staged");
    const covReports = join(covWork, "reports");
    const covEmpty = join(covWork, "empty-reports");
    mkdirSync(covStaged);
    mkdirSync(covReports);
    mkdirSync(covEmpty);
    makeDistFixture(covStaged, {
      name: "sample-sdk",
      version: "1.0.0",
      kind: "wheel",
    });
    writeFileSync(
      join(covStaged, "sample_sdk-1.0.0-cp313-cp313-win_arm64.whl"),
      readFileSync(join(covStaged, "sample_sdk-1.0.0-py3-none-any.whl")),
    );

    // Empty reports directory must fail closed (never treat missing reports as unsupported platforms).
    const covEmptyFail = run("uvx", [
      "--quiet",
      "--with",
      "packaging",
      "python3",
      pypiSmoke,
      "coverage",
      covStaged,
      covEmpty,
    ]);
    assert.notEqual(covEmptyFail.status, 0);
    assert.match(covEmptyFail.stdout, /No valid PyPI wheel smoke reports/);

    writeFileSync(
      join(covReports, "leg-0.json"),
      JSON.stringify({
        leg: "ubuntu-latest 3.13",
        tested: ["sample_sdk-1.0.0-py3-none-any.whl"],
        platforms: ["any", "manylinux_2_17_x86_64"],
      }),
    );

    // Missing report for one of two configured legs must fail closed before classifying untested wheels.
    const covMissingLeg = run("uvx", [
      "--quiet",
      "--with",
      "packaging",
      "python3",
      pypiSmoke,
      "coverage",
      covStaged,
      covReports,
      "--expected-legs",
      JSON.stringify(["ubuntu-latest 3.13", "ubuntu-latest 3.12"]),
    ]);
    assert.notEqual(covMissingLeg.status, 0);
    assert.match(covMissingLeg.stdout, /ubuntu-latest 3\.12/);

    const covWarn = run("uvx", [
      "--quiet",
      "--with",
      "packaging",
      "python3",
      pypiSmoke,
      "coverage",
      covStaged,
      covReports,
      "--expected-legs",
      JSON.stringify(["ubuntu-latest 3.13"]),
    ]);
    assert.equal(covWarn.status, 0, covWarn.stdout + covWarn.stderr);
    assert.match(covWarn.stdout, /::warning::.*win_arm64\.whl/);

    // Now leave the universal wheel untested on a runner that supports "any" -> fail closed!
    writeFileSync(
      join(covReports, "leg-0.json"),
      JSON.stringify({
        leg: "ubuntu-latest 3.13",
        tested: [],
        platforms: ["any", "manylinux_2_17_x86_64"],
      }),
    );
    const covFail = run("uvx", [
      "--quiet",
      "--with",
      "packaging",
      "python3",
      pypiSmoke,
      "coverage",
      covStaged,
      covReports,
      "--expected-legs",
      JSON.stringify(["ubuntu-latest 3.13"]),
    ]);
    assert.notEqual(covFail.status, 0);
    assert.match(
      covFail.stdout,
      /::error::.*sample_sdk-1\.0\.0-py3-none-any\.whl/,
    );

    // Real isolated venv wheel + sdist installation using --no-index --find-links,
    // including two compatible wheel variants for the same package with --recipe-venv.
    const realWork = mkdtempSync(join(scratch, "pypi-real-smoke-"));
    const realStaged = join(realWork, "staged");
    mkdirSync(realStaged);
    const baseWhl = makeDistFixture(realStaged, {
      name: "sample-sdk",
      version: "0.3.0",
      kind: "wheel",
    });
    // Second compatible build variant for the same distribution and version (PEP 427 build tag).
    const variantWhlName = "sample_sdk-0.3.0-1-py3-none-any.whl";
    writeFileSync(join(realStaged, variantWhlName), readFileSync(baseWhl));
    makeDistFixture(realStaged, {
      name: "sample-sdk",
      version: "0.3.0",
      kind: "sdist",
    });
    const reportPath = join(realWork, "reports/leg-0.json");
    const recipeVenv = join(realWork, "recipe-venv");
    const wheelRes = run(
      "uvx",
      [
        "--quiet",
        "--with",
        "packaging",
        "python3",
        pypiSmoke,
        "wheel",
        realStaged,
        "0.3.0",
        join(realWork, "wheel-venvs"),
        reportPath,
        "--leg",
        "ubuntu-latest 3.13",
        "--recipe-venv",
        recipeVenv,
      ],
      { env: { ...process.env, PYPI_SMOKE_PIP_ARGS: "--no-index" } },
    );
    assert.equal(wheelRes.status, 0, wheelRes.stdout + wheelRes.stderr);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.tested, [
      variantWhlName,
      "sample_sdk-0.3.0-py3-none-any.whl",
    ]);
    assert.deepEqual(report.extra_recipe_variants, [
      ["sample_sdk-0.3.0-py3-none-any.whl"],
    ]);
    assert.ok(report.platforms.includes("any"));

    // Coverage emits the extra variant matrix for pypi-wheel-recipe, and recipe-venv installs it cleanly.
    const ghOut = join(realWork, "gh-out");
    writeFileSync(ghOut, "");
    const covMulti = run(
      "uvx",
      [
        "--quiet",
        "--with",
        "packaging",
        "python3",
        pypiSmoke,
        "coverage",
        realStaged,
        join(realWork, "reports"),
        "--expected-legs",
        JSON.stringify(["ubuntu-latest 3.13"]),
      ],
      { env: { ...process.env, GITHUB_OUTPUT: ghOut } },
    );
    assert.equal(covMulti.status, 0, covMulti.stdout + covMulti.stderr);
    const outText = readFileSync(ghOut, "utf8");
    assert.match(outText, /has-extra-variants=true/);
    const matrixLine = outText
      .split("\n")
      .find((line) => line.startsWith("extra-variants="));
    assert.ok(matrixLine);
    const extraMatrix = JSON.parse(matrixLine.slice("extra-variants=".length));
    assert.equal(extraMatrix.include.length, 1);
    assert.deepEqual(JSON.parse(extraMatrix.include[0].wheels), [
      "sample_sdk-0.3.0-py3-none-any.whl",
    ]);

    const extraVenvRes = run(
      "uvx",
      [
        "--quiet",
        "--with",
        "packaging",
        "python3",
        pypiSmoke,
        "recipe-venv",
        realStaged,
        "0.3.0",
        join(realWork, "recipe-venv-2"),
        extraMatrix.include[0].wheels,
      ],
      { env: { ...process.env, PYPI_SMOKE_PIP_ARGS: "--no-index" } },
    );
    assert.equal(
      extraVenvRes.status,
      0,
      extraVenvRes.stdout + extraVenvRes.stderr,
    );

    // Non-canonical PEP 440 filename spelling must be rejected at staging even when packaging is installed.
    const nonCanonDir = join(realWork, "non-canon");
    mkdirSync(nonCanonDir);
    const devWhl = makeDistFixture(nonCanonDir, {
      name: "sample-sdk",
      version: "1.0.0.dev1",
      kind: "wheel",
    });
    writeFileSync(
      join(nonCanonDir, "sample_sdk-1.0.0dev1-py3-none-any.whl"),
      readFileSync(devWhl),
    );
    const nonCanonOnly = join(realWork, "non-canon-only");
    mkdirSync(nonCanonOnly);
    writeFileSync(
      join(nonCanonOnly, "sample_sdk-1.0.0dev1-py3-none-any.whl"),
      readFileSync(devWhl),
    );
    const nonCanonRes = run(
      "uvx",
      [
        "--quiet",
        "--with",
        "packaging",
        "python3",
        pypiBuild,
        "collect-and-validate",
        "1.0.0-dev.1",
        '["sample-sdk"]',
        "false",
        join(realWork, "non-canon-dest"),
        nonCanonOnly,
      ],
      {
        env: { ...process.env, PYPI_TWINE_BIN: makeStubTwine(realWork) },
      },
    );
    assert.notEqual(nonCanonRes.status, 0);
    assert.match(nonCanonRes.stdout, /1\.0\.0dev1.*1\.0\.0\.dev1/);

    const sdistRes = run(
      "uvx",
      [
        "--quiet",
        "--with",
        "packaging",
        "python3",
        pypiSmoke,
        "sdist",
        realStaged,
        "0.3.0",
        join(realWork, "sdist-venvs"),
      ],
      {
        env: {
          ...process.env,
          PYPI_SMOKE_PIP_ARGS: "--no-index --no-build-isolation",
        },
      },
    );
    assert.equal(sdistRes.status, 0, sdistRes.stdout + sdistRes.stderr);
  });

  test("publish/pypi.sh check and served handle 404, identical retry, mismatch, yanked, and polling", async () => {
    const work = mkdtempSync(join(scratch, "pypi-pub-"));
    const repo = join(work, "repo");
    const stagedDir = join(work, "staged");
    const uploadDir = join(work, "upload");
    mkdirSync(join(repo, ".github/intentional"), { recursive: true });
    mkdirSync(stagedDir);

    const whlPath = makeDistFixture(stagedDir, {
      name: "sample-sdk",
      version: "0.3.0",
      kind: "wheel",
    });
    const whlName = "sample_sdk-0.3.0-py3-none-any.whl";
    const whlBytes = readFileSync(whlPath);
    const whlSha = sha256(whlBytes);

    let mode = "404";
    let pollCount = 0;
    const server = createServer((req, res) => {
      if (req.url === "/simple/sample-sdk/") {
        assert.match(
          req.headers.accept ?? "",
          /application\/vnd\.pypi\.simple\.v1\+json/,
        );
        if (mode === "404") {
          res.writeHead(404).end();
          return;
        }
        if (mode === "poll" && ++pollCount < 2) {
          res.writeHead(404).end();
          return;
        }
        const sha = mode === "mismatch" ? "0".repeat(64) : whlSha;
        const yanked = mode === "yanked" ? "bad release" : false;
        res.writeHead(200, {
          "Content-Type": "application/vnd.pypi.simple.v1+json",
        });
        res.end(
          JSON.stringify({
            meta: { "api-version": "1.1" },
            name: "sample-sdk",
            files: [
              {
                filename: whlName,
                url: `/files/${whlName}`,
                hashes: { sha256: sha },
                yanked,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === `/files/${whlName}`) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(mode === "bad-bytes" ? Buffer.from("corrupted") : whlBytes);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      writeFileSync(
        join(repo, ".github/intentional/plan.json"),
        JSON.stringify({
          targets: {
            pypi: {
              kind: "pypi",
              release_unit: "intentional",
              follows: [],
              consumer_path: { registry: baseUrl, packages: ["sample-sdk"] },
            },
          },
          workflows: {
            built: "build.yml",
            "smoked:pypi": "smoke.yml",
            "published:pypi": "publish-pypi.yml",
          },
        }),
      );

      const outFile = join(work, "gh-out");
      const env = {
        ...process.env,
        PEP440_VERSION: "0.3.0",
        GITHUB_OUTPUT: outFile,
        STAGED: JSON.stringify({
          targets: { pypi: { files: [{ name: whlName, sha256: whlSha }] } },
        }),
        WAIT_SECONDS: "10",
        POLL_SECONDS: "1",
      };

      // 404 -> queues upload
      writeFileSync(outFile, "");
      const check404 = await runAsync(
        "bash",
        [pypiPublish, "check", stagedDir, uploadDir],
        { cwd: repo, env },
      );
      assert.equal(check404.status, 0, check404.stdout + check404.stderr);
      assert.match(readFileSync(outFile, "utf8"), /has-uploads=true/);
      assert.deepEqual(readdirSync(uploadDir), [whlName]);

      // 200 identical -> skips upload
      mode = "ok";
      writeFileSync(outFile, "");
      const checkOk = await runAsync(
        "bash",
        [pypiPublish, "check", stagedDir, uploadDir],
        { cwd: repo, env },
      );
      assert.equal(checkOk.status, 0, checkOk.stdout + checkOk.stderr);
      assert.match(readFileSync(outFile, "utf8"), /has-uploads=false/);
      assert.deepEqual(readdirSync(uploadDir), []);

      // 200 mismatch -> fails closed
      mode = "mismatch";
      const checkMismatch = await runAsync(
        "bash",
        [pypiPublish, "check", stagedDir, uploadDir],
        { cwd: repo, env },
      );
      assert.notEqual(checkMismatch.status, 0);
      assert.match(checkMismatch.stdout, /SHA-256/);

      // 200 yanked -> fails closed
      mode = "yanked";
      const checkYanked = await runAsync(
        "bash",
        [pypiPublish, "check", stagedDir, uploadDir],
        { cwd: repo, env },
      );
      assert.notEqual(checkYanked.status, 0);
      assert.match(checkYanked.stdout, /yanked/);

      // served: polls past 404 then verifies bytes
      mode = "poll";
      pollCount = 0;
      const servedOk = await runAsync("bash", [pypiPublish, "served"], {
        cwd: repo,
        env,
      });
      assert.equal(servedOk.status, 0, servedOk.stdout + servedOk.stderr);
      assert.ok(pollCount >= 2);

      // served: bad downloaded bytes -> fails immediately
      mode = "bad-bytes";
      const servedBad = await runAsync("bash", [pypiPublish, "served"], {
        cwd: repo,
        env,
      });
      assert.notEqual(servedBad.status, 0);
      assert.match(servedBad.stdout, /not the staged/);
    } finally {
      server.close();
    }
  });
});
