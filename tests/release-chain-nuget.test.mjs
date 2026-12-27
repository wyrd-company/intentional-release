import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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

const msbuildModel = () => {
  const model = structuredClone(intentionalModel);
  model.release_units.intentional.projections.push({
    adapter: "msbuild",
    file: "src/Transport.csproj",
    workspace_file: "src/Transport.csproj",
    mode: "committed",
    generic: false,
    native_identity: "Community.NServiceBus.Transport.Nats",
  });
  return model;
};

const makeNupkg = (
  outPath,
  { id, version, tfms = ["net8.0"], extraEntries = {}, signature = false },
) => {
  const script = `
import json, sys, zipfile
out_path, pkg_id, version, tfms_json, extras_json, add_sig = sys.argv[1:7]
tfms = json.loads(tfms_json)
extras = json.loads(extras_json)
nuspec = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">'
    '<metadata>'
    f'<id>{pkg_id}</id><version>{version}</version>'
    '<authors>Test</authors><description>Test</description>'
    '</metadata></package>'
)
with zipfile.ZipFile(out_path, "w") as zf:
    zf.writestr(f"{pkg_id}.nuspec", nuspec)
    for tfm in tfms:
        key = f"lib/{tfm}/{pkg_id}.dll"
        if key not in extras:
            zf.writestr(key, f"DLL-{pkg_id}-{version}-{tfm}".encode())
    for k, v in extras.items():
        zf.writestr(k, v.encode() if isinstance(v, str) else bytes(v))
    if add_sig == "true":
        zf.writestr(".signature.p7s", b"REPOSITORY-SIGNATURE-BYTES")
`;
  const res = run("python3", [
    "-c",
    script,
    outPath,
    id,
    version,
    JSON.stringify(tfms),
    JSON.stringify(extraEntries),
    String(signature),
  ]);
  assert.equal(res.status, 0, res.stderr);
};

const makeSnupkg = (
  outPath,
  { id, version, tfms = ["net8.0"], portable = true },
) => {
  const script = `
import json, sys, zipfile
out_path, pkg_id, version, tfms_json, portable = sys.argv[1:6]
tfms = json.loads(tfms_json)
nuspec = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">'
    '<metadata>'
    f'<id>{pkg_id}</id><version>{version}</version>'
    '<packageTypes><packageType name="SymbolsPackage" /></packageTypes>'
    '</metadata></package>'
)
magic = b"BSJB\\x01\\x00\\x01\\x00" if portable == "true" else b"Microsoft C/C++ MSF 7.00"
with zipfile.ZipFile(out_path, "w") as zf:
    zf.writestr(f"{pkg_id}.nuspec", nuspec)
    for tfm in tfms:
        zf.writestr(f"lib/{tfm}/{pkg_id}.pdb", magic + b"payload")
`;
  const res = run("python3", [
    "-c",
    script,
    outPath,
    id,
    version,
    JSON.stringify(tfms),
    String(portable),
  ]);
  assert.equal(res.status, 0, res.stderr);
};

describe("NuGet release-chain template", () => {
  test("renders default dotnet pack workflows, plan, and setup list", () => {
    const model = msbuildModel();
    const rendered = applied({
      release_model: model,
      targets: ["nuget"],
      nuget_unit: "intentional",
      announce: false,
      ci_workflow: "CI",
    });
    actionlint(rendered.target);

    const plan = rendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(model.release_units));
    assert.deepEqual(plan.targets.nuget, {
      kind: "nuget",
      release_unit: "intentional",
      follows: [],
      consumer_path: {
        registry: "https://api.nuget.org/v3/index.json",
        packages: ["Community.NServiceBus.Transport.Nats"],
      },
    });
    assert.equal(plan.workflows["smoked:nuget"], "smoke.yml");
    assert.equal(plan.workflows["published:nuget"], "publish-nuget.yml");

    const publishWf = readYaml(
      join(rendered.target, ".github/workflows/publish-nuget.yml"),
    );
    assert.equal(publishWf.jobs.publish.environment, undefined);
    for (const jobName of ["publish", "served"]) {
      const steps = publishWf.jobs[jobName].steps;
      assert.ok(
        steps.some(
          (s) =>
            s.uses?.startsWith("actions/setup-dotnet@") &&
            s.with?.["global-json-file"] === "global.json" &&
            s.if?.includes("hashFiles('global.json') != ''"),
        ),
        `publish-nuget.yml ${jobName} honors root global.json when nuget_dotnet_version is empty`,
      );
      assert.ok(
        steps.some(
          (s) =>
            s.run?.includes("builds/nuget.py check-sdk") &&
            s.if?.includes("hashFiles('global.json') == ''"),
        ),
        `publish-nuget.yml ${jobName} activates default SDK when global.json is absent`,
      );
    }
    const loginStep = publishWf.jobs.publish.steps.find((s) =>
      s.uses?.startsWith("NuGet/login@"),
    );
    assert.ok(loginStep, "publish-nuget.yml uses NuGet/login");
    assert.equal(loginStep.with.user, "${{ vars.NUGET_USER }}");

    const setup = setupList(rendered.result).join("\n");
    assert.match(setup, /publish-nuget\.yml/);
    assert.match(setup, /NUGET_USER/);
    assert.match(setup, /7 days/);
  });

  test("renders custom recipes, github-environment binding, and service promote.yml", () => {
    const model = msbuildModel();
    const envRendered = applied({
      release_model: model,
      targets: ["github-release", "nuget"],
      github_release_unit: "intentional",
      github_release_builds: ["linux-x86_64 ubuntu-latest"],
      github_release_recipe: "./.github/actions/build-release",
      github_release_smoke_recipe: "./.github/actions/smoke-release",
      github_release_rehearse: false,
      nuget_unit: "intentional",
      nuget_packages: ["Community.NServiceBus.Transport.Nats"],
      nuget_build_recipe: "./.github/actions/pack-nuget",
      nuget_dotnet_version: "10.0.x",
      nuget_smoke_tfm: "net10.0",
      nuget_smoke_recipe: "./.github/actions/smoke-nuget",
      nuget_from_release: true,
      approval: true,
      approval_path: "github-environment",
      approval_environment: "production",
      announce: false,
      ci_workflow: "CI",
    });
    actionlint(envRendered.target);

    const plan = envRendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(model.release_units));
    assert.deepEqual(plan.targets.nuget.follows, ["github-release"]);

    const publishWf = readYaml(
      join(envRendered.target, ".github/workflows/publish-nuget.yml"),
    );
    assert.equal(publishWf.jobs.publish.environment, "production");
    for (const jobName of ["publish", "served"]) {
      assert.ok(
        publishWf.jobs[jobName].steps.some((s) =>
          s.run?.includes("builds/nuget.py check-sdk"),
        ),
        `publish-nuget.yml ${jobName} verifies and activates explicit nuget_dotnet_version`,
      );
    }

    const buildWf = readYaml(
      join(envRendered.target, ".github/workflows/build.yml"),
    );
    assert.ok(
      buildWf.jobs.prepare.steps.some((s) =>
        s.run?.includes("builds/nuget.py check-sdk"),
      ),
      "build.yml verifies active .NET SDK matches explicit nuget_dotnet_version",
    );
    const smokeWf = readYaml(
      join(envRendered.target, ".github/workflows/smoke.yml"),
    );
    assert.ok(
      smokeWf.jobs.nuget.steps.some(
        (s) => s.env?.NUGET_DOTNET_VERSION === "10.0.x",
      ),
      "smoke.yml forwards explicit nuget_dotnet_version to smoke-nuget.py",
    );

    const svcRendered = applied({
      release_model: model,
      targets: ["nuget"],
      nuget_unit: "intentional",
      nuget_packages: ["Community.NServiceBus.Transport.Nats"],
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
      promoteWf.jobs["publish-nuget"].uses,
      "./.github/workflows/publish-nuget.yml",
    );
    assert.deepEqual(promoteWf.jobs["publish-nuget"].permissions, {
      contents: "write",
      "id-token": "write",
    });
    const svcSetup = setupList(svcRendered.result).join("\n");
    assert.match(svcSetup, /publish-nuget\.yml/);
  });

  test("rejects case-insensitive duplicate NuGet IDs and invalid package IDs", () => {
    const model = msbuildModel();
    const dup = render({
      release_model: model,
      targets: ["nuget"],
      nuget_unit: "intentional",
      nuget_packages: ["Foo.Bar", "foo.bar"],
      announce: false,
      ci_workflow: "CI",
    });
    assert.notEqual(dup.result.status, "applied");
    assert.match(JSON.stringify(dup.result), /case-insensitively/);

    for (const badId of ["Sample..Sdk", "Sample-", ".Sample"]) {
      const res = render({
        release_model: model,
        targets: ["nuget"],
        nuget_unit: "intentional",
        nuget_packages: [badId],
        announce: false,
        ci_workflow: "CI",
      });
      assert.notEqual(res.result.status, "applied", `should reject ${badId}`);
    }
  });
});

describe("NuGet build, smoke, and publish scripts", () => {
  const rendered = applied({
    release_model: msbuildModel(),
    targets: ["nuget"],
    nuget_unit: "intentional",
    nuget_packages: ["Community.NServiceBus.Transport.Nats"],
    announce: false,
    ci_workflow: "CI",
  });
  const nugetBuild = join(
    rendered.target,
    ".github/actions/intentional-release/builds/nuget.py",
  );
  const nugetSmoke = join(
    rendered.target,
    ".github/actions/intentional-release/download/smoke-nuget.py",
  );
  const nugetPublish = join(
    rendered.target,
    ".github/actions/intentional-release/publish/nuget.sh",
  );

  test("nuget.py validates .nupkg/.snupkg, rejects native PDBs and .symbols.nupkg, and compares entries excluding .signature.p7s", () => {
    const work = mkdtempSync(join(scratch, "nuget-build-"));
    const src = join(work, "src");
    const dest = join(work, "dest");
    mkdirSync(src);

    const pkgId = "Community.NServiceBus.Transport.Nats";
    makeNupkg(join(src, `${pkgId}.2.1.0.nupkg`), {
      id: pkgId,
      version: "2.1.0",
    });
    makeSnupkg(join(src, `${pkgId}.2.1.0.snupkg`), {
      id: pkgId,
      version: "2.1.0",
      portable: true,
    });

    const okRes = run("python3", [
      nugetBuild,
      "validate-and-stage",
      "2.1.0",
      JSON.stringify([pkgId]),
      src,
      dest,
    ]);
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    assert.deepEqual(readdirSync(dest).sort(), [
      `${pkgId}.2.1.0.nupkg`,
      `${pkgId}.2.1.0.snupkg`,
    ]);

    // Native Windows PDB rejected.
    const nativeDir = join(work, "native");
    mkdirSync(nativeDir);
    makeNupkg(join(nativeDir, `${pkgId}.2.1.0.nupkg`), {
      id: pkgId,
      version: "2.1.0",
    });
    makeSnupkg(join(nativeDir, `${pkgId}.2.1.0.snupkg`), {
      id: pkgId,
      version: "2.1.0",
      portable: false,
    });
    const badPdb = run("python3", [
      nugetBuild,
      "validate-and-stage",
      "2.1.0",
      JSON.stringify([pkgId]),
      nativeDir,
      join(work, "d-native"),
    ]);
    assert.notEqual(badPdb.status, 0);
    assert.match(badPdb.stdout, /Portable PDB/);

    // Legacy .symbols.nupkg rejected.
    const legacyDir = join(work, "legacy");
    mkdirSync(legacyDir);
    makeNupkg(join(legacyDir, `${pkgId}.2.1.0.nupkg`), {
      id: pkgId,
      version: "2.1.0",
    });
    makeNupkg(join(legacyDir, `${pkgId}.2.1.0.symbols.nupkg`), {
      id: pkgId,
      version: "2.1.0",
    });
    const badLegacy = run("python3", [
      nugetBuild,
      "validate-and-stage",
      "2.1.0",
      JSON.stringify([pkgId]),
      legacyDir,
      join(work, "d-legacy"),
    ]);
    assert.notEqual(badLegacy.status, 0);
    assert.match(badLegacy.stdout, /Legacy symbol package/);

    // Entry comparison ignores .signature.p7s and catches tampered DLLs.
    const signedCopy = join(work, "signed.nupkg");
    makeNupkg(signedCopy, { id: pkgId, version: "2.1.0", signature: true });
    const cmpOk = run("python3", [
      nugetBuild,
      "compare-entries",
      join(dest, `${pkgId}.2.1.0.nupkg`),
      signedCopy,
    ]);
    assert.equal(cmpOk.status, 0, cmpOk.stdout + cmpOk.stderr);

    const tamperedCopy = join(work, "tampered.nupkg");
    makeNupkg(tamperedCopy, {
      id: pkgId,
      version: "2.1.0",
      signature: true,
      extraEntries: { [`lib/net8.0/${pkgId}.dll`]: "TAMPERED" },
    });
    const cmpBad = run("python3", [
      nugetBuild,
      "compare-entries",
      join(dest, `${pkgId}.2.1.0.nupkg`),
      tamperedCopy,
    ]);
    assert.notEqual(cmpBad.status, 0);
    assert.match(cmpBad.stdout, /differing entries/);
  });

  test("smoke-nuget.py selects TFMs deterministically, builds isolated nuget.config, and rejects non-HTTPS sources", () => {
    const work = mkdtempSync(join(scratch, "nuget-smoke-"));
    const staged = join(work, "staged");
    mkdirSync(staged);
    makeNupkg(join(staged, "Sample.Pkg.1.0.0.nupkg"), {
      id: "Sample.Pkg",
      version: "1.0.0",
      tfms: ["netstandard2.0", "net8.0"],
    });

    const tfm10 = run("python3", [
      nugetSmoke,
      "select-tfm",
      staged,
      "10.0.100",
    ]);
    assert.equal(tfm10.status, 0, tfm10.stderr);
    assert.equal(tfm10.stdout.trim(), "net10.0");

    const tfmExplicit = run("python3", [
      nugetSmoke,
      "select-tfm",
      staged,
      "10.0.100",
      "net8.0",
    ]);
    assert.equal(tfmExplicit.stdout.trim(), "net8.0");

    // Analyzer-only / framework-agnostic package defaults to net<SDK_MAJOR>.0.
    const analyzerDir = join(work, "analyzer");
    mkdirSync(analyzerDir);
    makeNupkg(join(analyzerDir, "My.Analyzer.1.0.0.nupkg"), {
      id: "My.Analyzer",
      version: "1.0.0",
      tfms: [],
      extraEntries: { "analyzers/dotnet/cs/My.Analyzer.dll": "ANALYZER" },
    });
    const tfmAnalyzer = run("python3", [
      nugetSmoke,
      "select-tfm",
      analyzerDir,
      "10.0.100",
    ]);
    assert.equal(tfmAnalyzer.status, 0);
    assert.equal(tfmAnalyzer.stdout.trim(), "net10.0");

    // Incompatible net11.0-only package on SDK 10.0 fails clearly.
    const futureDir = join(work, "future");
    mkdirSync(futureDir);
    makeNupkg(join(futureDir, "Future.Pkg.1.0.0.nupkg"), {
      id: "Future.Pkg",
      version: "1.0.0",
      tfms: ["net11.0"],
    });
    const tfmFail = run("python3", [
      nugetSmoke,
      "select-tfm",
      futureDir,
      "10.0.100",
    ]);
    assert.notEqual(tfmFail.status, 0);
    assert.match(tfmFail.stdout, /nuget_dotnet_version/);

    // Isolated nuget.config preserves HTTPS sources & strips staged package from upstream mapping.
    const repoWithHttps = join(work, "repo-https");
    mkdirSync(repoWithHttps);
    writeFileSync(
      join(repoWithHttps, "nuget.config"),
      `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
    <add key="extra" value="https://packages.example.com/v3/index.json" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="nuget.org">
      <package pattern="*" />
      <package pattern="Sample.Pkg" />
    </packageSource>
    <packageSource key="extra">
      <package pattern="Extra.*" />
    </packageSource>
  </packageSourceMapping>
</configuration>`,
    );
    const outCfg = join(work, "out-nuget.config");
    const cfgOk = run("python3", [
      nugetSmoke,
      "write-config",
      staged,
      '["Sample.Pkg"]',
      repoWithHttps,
      outCfg,
    ]);
    assert.equal(cfgOk.status, 0, cfgOk.stdout + cfgOk.stderr);
    const xml = readFileSync(outCfg, "utf8");
    assert.match(
      xml,
      /<packageSource key="local-staged">\s*<package pattern="Sample\.Pkg" \/>/,
    );
    assert.match(
      xml,
      /<add key="extra" value="https:\/\/packages\.example\.com\/v3\/index\.json" \/>/,
    );
    assert.doesNotMatch(
      xml,
      /<packageSource key="nuget\.org">[\s\S]*?<package pattern="Sample\.Pkg"/,
    );

    // Non-HTTPS repo source rejected.
    const repoBad = join(work, "repo-bad");
    mkdirSync(repoBad);
    writeFileSync(
      join(repoBad, "nuget.config"),
      `<configuration><packageSources><add key="local" value="http://insecure.local/v3" /></packageSources></configuration>`,
    );
    const cfgBad = run("python3", [
      nugetSmoke,
      "write-config",
      staged,
      '["Sample.Pkg"]',
      repoBad,
      join(work, "bad.config"),
    ]);
    assert.notEqual(cfgBad.status, 0);
    assert.match(cfgBad.stdout, /non-HTTPS/);

    // verify-snupkg matches companions case-insensitively, catches PDB without matching assembly,
    // and passes when matched.
    const symWork = mkdtempSync(join(scratch, "nuget-sym-"));
    makeNupkg(join(symWork, "Sample.Pkg.1.0.0.nupkg"), {
      id: "Sample.Pkg",
      version: "1.0.0",
      tfms: ["net8.0"],
    });
    makeSnupkg(join(symWork, "sample.pkg.1.0.0.snupkg"), {
      id: "Sample.Pkg",
      version: "1.0.0",
      tfms: ["net8.0"],
    });
    const symOk = run("python3", [nugetSmoke, "verify-snupkg", symWork]);
    assert.equal(symOk.status, 0, symOk.stdout + symOk.stderr);

    makeSnupkg(join(symWork, "sample.pkg.1.0.0.snupkg"), {
      id: "Sample.Pkg",
      version: "1.0.0",
      tfms: ["net9.0"],
    });
    const symMismatch = run("python3", [nugetSmoke, "verify-snupkg", symWork]);
    assert.notEqual(symMismatch.status, 0);
    assert.match(symMismatch.stdout, /no matching assembly/);

    // Conflicting global.json vs configured nuget_dotnet_version fails closed with a setup error
    // in both nuget.py check-sdk and smoke-nuget.py smoke.
    const sdkWork = mkdtempSync(join(scratch, "nuget-sdk-"));
    const sdkRepo = join(sdkWork, "repo");
    const sdkStaged = join(sdkWork, "staged");
    mkdirSync(sdkRepo);
    mkdirSync(sdkStaged);
    makeNupkg(join(sdkStaged, "Sample.Pkg.1.0.0.nupkg"), {
      id: "Sample.Pkg",
      version: "1.0.0",
      tfms: ["net8.0"],
    });
    writeFileSync(
      join(sdkRepo, "global.json"),
      JSON.stringify({ sdk: { version: "8.0.100", rollForward: "disable" } }),
    );
    const fakeDotnet = join(sdkWork, "fake-dotnet");
    writeFileSync(
      fakeDotnet,
      `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then
  if [[ "\${FAKE_DOTNET_MODE:-}" == "exit155" ]]; then
    echo "The command could not be loaded, possibly because global.json requested 8.0.100" >&2
    exit 155
  fi
  echo "\${FAKE_DOTNET_VERSION:-10.0.100}"
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    const checkFail155 = run(
      "python3",
      [nugetBuild, "check-sdk", "10.0.x", sdkRepo],
      {
        env: {
          ...process.env,
          DOTNET_BIN: fakeDotnet,
          FAKE_DOTNET_MODE: "exit155",
        },
      },
    );
    assert.notEqual(checkFail155.status, 0);
    assert.match(
      checkFail155.stdout,
      /global\.json conflicts with configured nuget_dotnet_version/,
    );

    const checkFailWrongSdk = run(
      "python3",
      [nugetBuild, "check-sdk", "10.0.x", sdkRepo],
      {
        env: {
          ...process.env,
          DOTNET_BIN: fakeDotnet,
          FAKE_DOTNET_VERSION: "8.0.404",
        },
      },
    );
    assert.notEqual(checkFailWrongSdk.status, 0);
    assert.match(checkFailWrongSdk.stdout, /8\.0\.404.*10\.0\.x/);

    const checkOkSdk = run(
      "python3",
      [nugetBuild, "check-sdk", "10.0.x", sdkRepo],
      {
        env: {
          ...process.env,
          DOTNET_BIN: fakeDotnet,
          FAKE_DOTNET_VERSION: "10.0.100",
        },
      },
    );
    assert.equal(checkOkSdk.status, 0, checkOkSdk.stdout + checkOkSdk.stderr);

    const smokeFail155 = run(
      "python3",
      [
        nugetSmoke,
        "smoke",
        sdkStaged,
        "1.0.0",
        '["Sample.Pkg"]',
        sdkRepo,
        join(sdkWork, "work"),
        "",
        "10.0.x",
      ],
      {
        env: {
          ...process.env,
          DOTNET_BIN: fakeDotnet,
          FAKE_DOTNET_MODE: "exit155",
        },
      },
    );
    assert.notEqual(smokeFail155.status, 0);
    assert.match(
      smokeFail155.stdout,
      /global\.json conflicts with configured nuget_dotnet_version/,
    );

    // Multi-SDK fixture (8.0.100 and 10.0.100 installed, no global.json):
    // default CLI picks highest (10.0.100), while explicit 8.0.x activates 8.0.100 in both helpers.
    const multiRoot = join(sdkWork, "multi-dotnet");
    mkdirSync(join(multiRoot, "sdk", "8.0.100"), { recursive: true });
    mkdirSync(join(multiRoot, "sdk", "10.0.100"), { recursive: true });
    mkdirSync(join(multiRoot, "host"), { recursive: true });
    mkdirSync(join(multiRoot, "shared"), { recursive: true });
    const multiDotnet = join(multiRoot, "dotnet");
    writeFileSync(
      multiDotnet,
      `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(__file__).resolve().parent
sdks = sorted(p.name for p in (root / "sdk").iterdir() if p.is_dir())
if len(sys.argv) >= 2 and sys.argv[1] == "--list-sdks":
    for v in sdks:
        print(f"{v} [{root / 'sdk'}]")
    sys.exit(0)
if len(sys.argv) >= 2 and sys.argv[1] == "--version":
    cur = Path.cwd()
    pinned = None
    for d in (cur, *cur.parents):
        g = d / "global.json"
        if g.is_file():
            pinned = json.loads(g.read_text()).get("sdk", {}).get("version")
            break
    if pinned:
        if pinned not in sdks:
            print(f"global.json requested {pinned}", file=sys.stderr)
            sys.exit(155)
        print(pinned)
        sys.exit(0)
    def key(v): return tuple(int(x) for x in v.split(".")[:3])
    print(max(sdks, key=key))
    sys.exit(0)
sys.exit(0)
`,
      { mode: 0o755 },
    );

    const cleanRepo = join(sdkWork, "clean-repo");
    mkdirSync(cleanRepo);
    assert.equal(
      run(multiDotnet, ["--version"], { cwd: cleanRepo }).stdout.trim(),
      "10.0.100",
    );

    const overlayDir = join(sdkWork, "overlay-sdk");
    const ghEnv = join(sdkWork, "gh-env");
    const ghPath = join(sdkWork, "gh-path");
    writeFileSync(ghEnv, "");
    writeFileSync(ghPath, "");
    const checkMulti8 = run(
      "python3",
      [nugetBuild, "check-sdk", "8.0.x", cleanRepo, overlayDir],
      {
        env: {
          ...process.env,
          DOTNET_BIN: multiDotnet,
          GITHUB_ENV: ghEnv,
          GITHUB_PATH: ghPath,
        },
      },
    );
    assert.equal(
      checkMulti8.status,
      0,
      checkMulti8.stdout + checkMulti8.stderr,
    );
    assert.match(checkMulti8.stdout, /activated \.NET SDK 8\.0\.100/);
    assert.match(
      readFileSync(ghEnv, "utf8"),
      new RegExp(`DOTNET_ROOT=${overlayDir}`),
    );
    assert.match(readFileSync(ghPath, "utf8"), new RegExp(overlayDir));
    assert.equal(
      run(join(overlayDir, "dotnet"), ["--version"], {
        cwd: cleanRepo,
      }).stdout.trim(),
      "8.0.100",
    );

    const smokeMulti8 = run(
      "python3",
      [
        nugetSmoke,
        "smoke",
        sdkStaged,
        "1.0.0",
        '["Sample.Pkg"]',
        cleanRepo,
        join(sdkWork, "multi-smoke-work"),
        "",
        "8.0.x",
      ],
      { env: { ...process.env, DOTNET_BIN: multiDotnet } },
    );
    assert.equal(
      smokeMulti8.status,
      0,
      smokeMulti8.stdout + smokeMulti8.stderr,
    );
    assert.match(smokeMulti8.stdout, /SDK 8\.0\.100/);
    assert.match(smokeMulti8.stdout, /TargetFramework: net8\.0/);

    // Incompatible committed global.json (8.0.100) still fails against 10.0.x on the multi-SDK fixture.
    const conflictCheck = run(
      "python3",
      [nugetBuild, "check-sdk", "10.0.x", sdkRepo, overlayDir],
      { env: { ...process.env, DOTNET_BIN: multiDotnet } },
    );
    assert.notEqual(conflictCheck.status, 0);
    assert.match(
      conflictCheck.stdout,
      /global\.json selected \.NET SDK '8\.0\.100'/,
    );
  });

  test("publish/nuget.sh check, publish (.snupkg HTTP 201/202/409 retry & deadline), and served (verify + entry compare)", async () => {
    const work = mkdtempSync(join(scratch, "nuget-pub-"));
    const repo = join(work, "repo");
    const stagedDir = join(work, "staged");
    const planDir = join(work, "plan");
    mkdirSync(join(repo, ".github/intentional"), { recursive: true });
    mkdirSync(stagedDir);

    const pkgId = "Community.NServiceBus.Transport.Nats";
    const pkgLower = pkgId.toLowerCase();
    const nupkgName = `${pkgId}.2.1.0.nupkg`;
    const snupkgName = `${pkgId}.2.1.0.snupkg`;
    makeNupkg(join(stagedDir, nupkgName), { id: pkgId, version: "2.1.0" });
    makeSnupkg(join(stagedDir, snupkgName), { id: pkgId, version: "2.1.0" });
    const signedNupkgPath = join(work, "signed.nupkg");
    makeNupkg(signedNupkgPath, {
      id: pkgId,
      version: "2.1.0",
      signature: true,
    });
    const tamperedNupkgPath = join(work, "tampered.nupkg");
    makeNupkg(tamperedNupkgPath, {
      id: pkgId,
      version: "2.1.0",
      signature: true,
      extraEntries: { [`lib/net8.0/${pkgId}.dll`]: "TAMPERED" },
    });

    const nupkgSha = sha256(readFileSync(join(stagedDir, nupkgName)));
    const snupkgSha = sha256(readFileSync(join(stagedDir, snupkgName)));

    let mode = "404";
    let pollCount = 0;
    let snupkgMode = "409-then-201";
    let snupkgAttempts = 0;
    let sawApiKey = "";
    const server = createServer((req, res) => {
      if (req.url === "/v3/index.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: "3.0.0",
            resources: [
              {
                "@id": `${baseUrl}/v3-flatcontainer/`,
                "@type": "PackageBaseAddress/3.0.0",
              },
              {
                "@id": `${baseUrl}/api/v2/symbolpackage`,
                "@type": "SymbolPackagePublish/4.9.0",
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/v2/symbolpackage" && req.method === "PUT") {
        sawApiKey = String(req.headers["x-nuget-apikey"] ?? "");
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          snupkgAttempts += 1;
          if (snupkgMode === "202") {
            res.writeHead(202, { "Content-Type": "text/plain" });
            res.end("Accepted");
            return;
          }
          if (snupkgMode === "always-409") {
            res.writeHead(409, { "Content-Type": "text/plain" });
            res.end("Pending symbol validation");
            return;
          }
          if (snupkgMode === "409-then-201") {
            if (snupkgAttempts === 1) {
              res.writeHead(409, { "Content-Type": "text/plain" });
              res.end("Pending symbol validation");
            } else {
              res.writeHead(201, { "Content-Type": "text/plain" });
              res.end("Created");
            }
            return;
          }
          if (snupkgMode === "409-then-slow-201") {
            if (snupkgAttempts === 1) {
              res.writeHead(409, { "Content-Type": "text/plain" });
              res.end("Pending symbol validation");
            } else {
              const timer = setTimeout(() => {
                if (!res.writableEnded) {
                  res.writeHead(201, { "Content-Type": "text/plain" });
                  res.end("Created too late");
                }
              }, 5000);
              res.on("close", () => clearTimeout(timer));
            }
            return;
          }
          res.writeHead(201).end("Created");
        });
        return;
      }
      if (req.url === `/v3-flatcontainer/${pkgLower}/index.json`) {
        if (mode === "404") {
          res.writeHead(404).end();
          return;
        }
        if (mode === "poll" && ++pollCount < 2) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ versions: ["2.0.1", "2.1.0"] }));
        return;
      }
      if (
        req.url ===
        `/v3-flatcontainer/${pkgLower}/2.1.0/${pkgLower}.2.1.0.nupkg`
      ) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(
          readFileSync(
            mode === "tampered" ? tamperedNupkgPath : signedNupkgPath,
          ),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Mock dotnet shim for .nupkg push and verify --all (.snupkg uses the real curl V3 client).
    const logFile = join(work, "dotnet.log");
    const mockDotnet = join(work, "mock-dotnet");
    writeFileSync(
      mockDotnet,
      `#!/usr/bin/env bash
echo "$*" >> "$MOCK_DOTNET_LOG"
if [[ "$1 $2 $3" == "nuget verify --all" ]]; then
  if [[ "\${MOCK_VERIFY_FAIL:-0}" == "1" ]]; then
    echo "Signature verification failed" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    try {
      writeFileSync(
        join(repo, ".github/intentional/plan.json"),
        JSON.stringify({
          targets: {
            nuget: {
              kind: "nuget",
              release_unit: "intentional",
              follows: [],
              consumer_path: {
                registry: `${baseUrl}/v3/index.json`,
                packages: [pkgId],
              },
            },
          },
          workflows: {
            built: "build.yml",
            "smoked:nuget": "smoke.yml",
            "published:nuget": "publish-nuget.yml",
          },
        }),
      );

      const outFile = join(work, "gh-out");
      const baseEnv = {
        ...process.env,
        VERSION: "2.1.0",
        GITHUB_OUTPUT: outFile,
        DOTNET_BIN: mockDotnet,
        MOCK_DOTNET_LOG: logFile,
        NUGET_API_KEY: "temporary-oidc-key",
        STAGED: JSON.stringify({
          targets: {
            nuget: {
              files: [
                { name: nupkgName, sha256: nupkgSha },
                { name: snupkgName, sha256: snupkgSha },
              ],
            },
          },
        }),
        WAIT_SECONDS: "10",
        POLL_SECONDS: "1",
        SNUPKG_WAIT_SECONDS: "3",
        SNUPKG_POLL_SECONDS: "1",
      };

      // 404 -> plans both .nupkg and .snupkg.
      writeFileSync(outFile, "");
      const check404 = await runAsync(
        "bash",
        [nugetPublish, "check", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.equal(check404.status, 0, check404.stdout + check404.stderr);
      assert.match(readFileSync(outFile, "utf8"), /has-pushes=true/);
      assert.match(
        readFileSync(join(planDir, "nupkgs.txt"), "utf8"),
        new RegExp(nupkgName),
      );
      assert.match(
        readFileSync(join(planDir, "snupkgs.txt"), "utf8"),
        new RegExp(snupkgName),
      );

      // publish: 1st .snupkg PUT returns 409, 2nd returns HTTP 201 Created within budget.
      writeFileSync(logFile, "");
      snupkgMode = "409-then-201";
      snupkgAttempts = 0;
      sawApiKey = "";
      const pubOk = await runAsync(
        "bash",
        [nugetPublish, "publish", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.equal(pubOk.status, 0, pubOk.stdout + pubOk.stderr);
      const logText = readFileSync(logFile, "utf8");
      assert.match(logText, /--no-symbols --skip-duplicate/);
      assert.equal(snupkgAttempts, 2);
      assert.equal(sawApiKey, "temporary-oidc-key");

      // publish: HTTP 202 Accepted must fail closed (only HTTP 201 Created confirms symbol acceptance).
      snupkgMode = "202";
      snupkgAttempts = 0;
      const pubFail202 = await runAsync(
        "bash",
        [nugetPublish, "publish", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.notEqual(pubFail202.status, 0);
      assert.match(
        pubFail202.stdout,
        /HTTP 202 Accepted instead of HTTP 201 Created/,
      );
      assert.equal(snupkgAttempts, 1);

      // publish: 409 followed by a slow 201 (5s delay) with a 3s budget must abort in-flight and fail within budget.
      snupkgMode = "409-then-slow-201";
      snupkgAttempts = 0;
      const startSlow = Date.now();
      const pubFailSlow = await runAsync(
        "bash",
        [nugetPublish, "publish", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      const elapsedSlowMs = Date.now() - startSlow;
      assert.notEqual(pubFailSlow.status, 0);
      assert.equal(snupkgAttempts, 2);
      assert.ok(
        elapsedSlowMs < 4500,
        `expected in-flight deadline enforcement under 4.5s, got ${elapsedSlowMs}ms`,
      );

      // publish: persistent 409 fails closed after SNUPKG_WAIT_SECONDS.
      snupkgMode = "always-409";
      snupkgAttempts = 0;
      const pubFail409 = await runAsync(
        "bash",
        [nugetPublish, "publish", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.notEqual(pubFail409.status, 0);
      assert.match(pubFail409.stdout, /HTTP 409 Conflict/);

      // check on retry when signed .nupkg is already served identically: skips .nupkg, keeps .snupkg.
      mode = "ok";
      writeFileSync(outFile, "");
      const checkRetry = await runAsync(
        "bash",
        [nugetPublish, "check", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.equal(checkRetry.status, 0, checkRetry.stdout + checkRetry.stderr);
      assert.equal(
        readFileSync(join(planDir, "nupkgs.txt"), "utf8").trim(),
        "",
      );
      assert.match(
        readFileSync(join(planDir, "snupkgs.txt"), "utf8"),
        new RegExp(snupkgName),
      );

      // check when served .nupkg has tampered entry: fails closed before sign-in.
      mode = "tampered";
      const checkTampered = await runAsync(
        "bash",
        [nugetPublish, "check", stagedDir, planDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.notEqual(checkTampered.status, 0);
      assert.match(checkTampered.stdout, /differing entries/);

      // served: polls past 404, verifies signature, compares entries excluding .signature.p7s.
      mode = "poll";
      pollCount = 0;
      const servedOk = await runAsync(
        "bash",
        [nugetPublish, "served", stagedDir],
        {
          cwd: repo,
          env: baseEnv,
        },
      );
      assert.equal(servedOk.status, 0, servedOk.stdout + servedOk.stderr);
      assert.ok(pollCount >= 2);

      // served: dotnet nuget verify --all failure fails immediately.
      mode = "ok";
      const servedBadSig = await runAsync(
        "bash",
        [nugetPublish, "served", stagedDir],
        {
          cwd: repo,
          env: { ...baseEnv, MOCK_VERIFY_FAIL: "1" },
        },
      );
      assert.notEqual(servedBadSig.status, 0);
      assert.match(servedBadSig.stdout, /dotnet nuget verify --all failed/);
    } finally {
      server.close();
    }
  });
});
