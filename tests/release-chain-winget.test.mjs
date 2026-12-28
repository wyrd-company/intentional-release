import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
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
  filesIn,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const gitHome = mkdtempSync(join(scratch, "winget-git-home-"));
const gitEnv = {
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

const run = (command, args, { cwd, env, input } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, ...gitEnv, ...env },
  });
  assert.ifError(result.error);
  return result;
};
const ok = (command, args, options) => {
  const result = run(command, args, options);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")}: ${result.stdout}${result.stderr}`,
  );
  return result.stdout.trim();
};
const runAsync = (command, args, { cwd, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...gitEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
const okAsync = async (command, args, options) => {
  const result = await runAsync(command, args, options);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")}: ${result.stdout}${result.stderr}`,
  );
  return result.stdout.trim();
};
const workflowOf = (rendered, file) =>
  JSON.parse(
    ok("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const wingetBaseAnswers = {
  release_model: intentionalModel,
  ...intentionalAnswers,
  targets: ["github-release", "winget"],
  winget_repository: "microsoft/winget-pkgs",
  winget_package_identifier: "WyrdCompany.Intentional",
  winget_manifest_recipe: "./.github/actions/winget-manifest",
  winget_smoke_command: "intentional --version",
};

const writeValidWingetManifests = (
  dir,
  { version, url, hash, pkgId = "WyrdCompany.Intentional" },
) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${pkgId}.yaml`),
    `PackageIdentifier: ${pkgId}\nPackageVersion: ${version}\nDefaultLocale: en-US\nManifestType: version\nManifestVersion: 1.6.0\n`,
  );
  writeFileSync(
    join(dir, `${pkgId}.locale.en-US.yaml`),
    `PackageIdentifier: ${pkgId}\nPackageVersion: ${version}\nPackageLocale: en-US\nPublisher: Wyrd Company\nPackageName: Intentional\nLicense: MIT\nShortDescription: Release versioning CLI\nManifestType: defaultLocale\nManifestVersion: 1.6.0\n`,
  );
  writeFileSync(
    join(dir, `${pkgId}.installer.yaml`),
    `PackageIdentifier: ${pkgId}\nPackageVersion: ${version}\nInstallerType: zip\nNestedInstallerType: portable\nInstallers:\n  - Architecture: x64\n    InstallerUrl: ${url}\n    InstallerSha256: ${hash.toUpperCase()}\nManifestType: installer\nManifestVersion: 1.6.0\n`,
  );
};

describe("winget interview guards and rendering", () => {
  test("stops when github-release is missing or no Windows smoke runner exists", () => {
    const noRelease = render({
      ...wingetBaseAnswers,
      targets: ["winget"],
    });
    assert.equal(noRelease.result.status, "ended");
    assert.equal(noRelease.result.kind, "stop");
    assert.match(noRelease.result.label, /GitHub Release target/);

    const noWindows = render({
      ...wingetBaseAnswers,
      github_release_builds: ["linux-x86_64 ubuntu-latest"],
      github_release_archives: [],
    });
    assert.equal(noWindows.result.status, "ended");
    assert.equal(noWindows.result.kind, "stop");
    assert.match(noWindows.result.label, /Windows smoke runner/);
  });

  test("renders publish-winget.yml on ubuntu-latest, rehearsal jobs, valid v4 plan, and setup instructions", () => {
    const rendered = applied(wingetBaseAnswers);
    const plan = rendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.targets.winget, {
      kind: "winget",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        repository: "microsoft/winget-pkgs",
        package_identifier: "WyrdCompany.Intentional",
      },
    });
    assert.equal(plan.workflows["published:winget"], "publish-winget.yml");

    const paths = filesIn(rendered.target);
    assert.ok(paths.includes(".github/workflows/publish-winget.yml"));
    assert.ok(
      paths.includes(".github/actions/intentional-release/builds/winget.py"),
    );
    assert.ok(
      paths.includes(
        ".github/actions/intentional-release/download/smoke-winget.py",
      ),
    );
    assert.ok(
      paths.includes(
        ".github/actions/intentional-release/download/smoke-winget.ps1",
      ),
    );
    assert.ok(
      paths.includes(".github/actions/intentional-release/publish/winget.sh"),
    );

    const publishWf = workflowOf(rendered, "publish-winget.yml");
    assert.equal(publishWf.jobs.download["runs-on"], "ubuntu-latest");
    assert.equal(publishWf.jobs.publish["runs-on"], "ubuntu-latest");
    assert.deepEqual(publishWf.jobs.download.permissions, { contents: "read" });
    assert.deepEqual(publishWf.jobs.publish.permissions, { contents: "read" });
    assert.ok("WINGET_PUBLISH_TOKEN" in publishWf.on.workflow_call.secrets);

    const releaseWf = workflowOf(rendered, "release.yml");
    assert.deepEqual(releaseWf.jobs["publish-winget"].permissions, {
      contents: "read",
    });
    assert.deepEqual(releaseWf.jobs["publish-winget"].secrets, {
      WINGET_PUBLISH_TOKEN: "${{ secrets.WINGET_PUBLISH_TOKEN }}",
    });

    const smokeWf = workflowOf(rendered, "smoke.yml");
    const rehearse = workflowOf(rendered, "rehearse.yml");
    assert.ok(rehearse.jobs["winget-manifest"]);
    assert.ok(rehearse.jobs.winget);

    // Both generated WinGet Windows jobs provision SHA-256 verified yq before smoke-winget.ps1.
    for (const [label, job] of [
      ["smoke.yml winget", smokeWf.jobs.winget],
      ["rehearse.yml winget", rehearse.jobs.winget],
    ]) {
      assert.equal(job["runs-on"], "windows-latest", label);
      const yqIndex = job.steps.findIndex((s) =>
        s.name?.startsWith("Install yq "),
      );
      const smokeIndex = job.steps.findIndex((s) =>
        s.run?.includes("smoke-winget.ps1"),
      );
      assert.ok(yqIndex >= 0, `${label} installs yq`);
      assert.ok(
        smokeIndex > yqIndex,
        `${label} installs yq before smoke-winget.ps1`,
      );
      const yqStep = job.steps[yqIndex];
      assert.equal(yqStep.shell, "pwsh", label);
      assert.match(
        yqStep.env.YQ_SHA256_WINDOWS_X86_64,
        /^[0-9a-f]{64}$/,
        label,
      );
      assert.match(yqStep.run, /yq_windows_amd64\.exe/, label);
      assert.match(yqStep.run, /Get-FileHash/, label);
      assert.match(yqStep.run, /GITHUB_PATH/, label);
    }
    actionlint(rendered.target);

    const setup = setupList(rendered.result).join("\n");
    assert.match(setup, /WINGET_PUBLISH_TOKEN/);
    assert.match(setup, /public_repo and workflow/);
    assert.match(setup, /Contributor License Agreement/);
  });
});

describe("builds/winget.py and download/smoke-winget.py", () => {
  const rendered = applied(wingetBaseAnswers);
  const wingetPy = join(
    rendered.target,
    ".github/actions/intentional-release/builds/winget.py",
  );
  const smokePy = join(
    rendered.target,
    ".github/actions/intentional-release/download/smoke-winget.py",
  );

  test("validates LF-only multi-file manifests, rejects CRLF and hash mismatch, and rewrites loopback InstallerUrl only", () => {
    const dir = mkdtempSync(join(scratch, "winget-val-"));
    const relDir = join(dir, "github-release");
    const manifestsDir = join(dir, "manifests");
    const outDir = join(dir, "smoke-manifests");
    mkdirSync(relDir);

    const zipBytes = Buffer.from("fake-winget-zip-bytes");
    const hash = sha256(zipBytes);
    writeFileSync(join(relDir, "intentional-windows-x86_64.zip"), zipBytes);
    writeFileSync(
      join(relDir, "SHA256SUMS"),
      `${hash}  intentional-windows-x86_64.zip\n`,
    );

    const url =
      "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip";
    writeValidWingetManifests(manifestsDir, { version: "0.8.0", url, hash });

    ok("python3", [
      wingetPy,
      "validate",
      manifestsDir,
      "WyrdCompany.Intentional",
      "0.8.0",
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
    ]);

    // Loopback rewrite changes ONLY InstallerUrl (including quoted "InstallerUrl" keys) while keeping InstallerSha256 identical.
    const arm64Bytes = Buffer.from("fake-winget-arm64-zip-bytes");
    const arm64Hash = sha256(arm64Bytes);
    writeFileSync(join(relDir, "intentional-windows-arm64.zip"), arm64Bytes);
    writeFileSync(
      join(relDir, "SHA256SUMS"),
      `${hash}  intentional-windows-x86_64.zip\n${arm64Hash}  intentional-windows-arm64.zip\n`,
    );
    const arm64Url =
      "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-arm64.zip";
    writeFileSync(
      join(manifestsDir, "WyrdCompany.Intentional.installer.yaml"),
      `PackageIdentifier: WyrdCompany.Intentional\nPackageVersion: 0.8.0\nInstallerType: zip\nNestedInstallerType: portable\nInstallers:\n  - Architecture: x64\n    InstallerUrl: ${url}\n    InstallerSha256: ${hash.toUpperCase()}\n  - Architecture: arm64\n    "InstallerUrl": "${arm64Url}"\n    InstallerSha256: ${arm64Hash.toUpperCase()}\nManifestType: installer\nManifestVersion: 1.6.0\n`,
    );
    const extractedUrls = ok("python3", [
      wingetPy,
      "installer-urls",
      join(manifestsDir, "WyrdCompany.Intentional.installer.yaml"),
    ]).split(/\r?\n/);
    assert.deepEqual(extractedUrls, [url, arm64Url]);

    ok("python3", [
      smokePy,
      "rewrite-loopback",
      manifestsDir,
      outDir,
      "http://127.0.0.1:45678",
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
    ]);
    const rewrittenInstaller = readFileSync(
      join(outDir, "WyrdCompany.Intentional.installer.yaml"),
      "utf8",
    );
    assert.match(
      rewrittenInstaller,
      /InstallerUrl: http:\/\/127\.0\.0\.1:45678\/intentional-windows-x86_64\.zip/,
    );
    assert.match(
      rewrittenInstaller,
      /"InstallerUrl": "http:\/\/127\.0\.0\.1:45678\/intentional-windows-arm64\.zip"/,
    );
    assert.equal(rewrittenInstaller.includes("github.com"), false);
    assert.match(
      rewrittenInstaller,
      new RegExp(`InstallerSha256: ${hash.toUpperCase()}`),
    );
    assert.match(
      rewrittenInstaller,
      new RegExp(`InstallerSha256: ${arm64Hash.toUpperCase()}`),
    );

    // Smoke PowerShell script requires package-specific portable ARP identity,
    // reads WinGet's actual TargetFullPath/SymlinkFullPath registry values plus
    // archive-backed InstallLocation executables, and verifies cleanup after uninstall.
    const smokePs1 = readFileSync(
      join(
        rendered.target,
        ".github/actions/intentional-release/download/smoke-winget.ps1",
      ),
      "utf8",
    );
    assert.equal(smokePs1.includes("*DefaultSource*"), false);
    assert.equal(smokePs1.includes("PortableTargetFullPath"), false);
    assert.equal(smokePs1.includes("PortableSymlinkFullPath"), false);
    assert.match(smokePs1, /\$\{packageId\}_\*/);
    assert.match(smokePs1, /@\("TargetFullPath", "SymlinkFullPath"\)/);
    assert.match(
      smokePs1,
      /Get-ChildItem -LiteralPath \$installLoc -Recurse -File -Filter "\*\.exe"/,
    );
    assert.match(smokePs1, /\$registeredPaths\.Count -eq 0/);
    assert.match(
      smokePs1,
      /winget uninstall --id \$verifiedProductCode --exact/,
    );

    // Reject CRLF line endings.
    const crlfPath = join(manifestsDir, "WyrdCompany.Intentional.yaml");
    const orig = readFileSync(crlfPath, "utf8");
    writeFileSync(crlfPath, orig.replaceAll("\n", "\r\n"));
    const crlfRes = run("python3", [
      wingetPy,
      "validate",
      manifestsDir,
      "WyrdCompany.Intentional",
      "0.8.0",
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
    ]);
    assert.notEqual(crlfRes.status, 0);
    assert.match(crlfRes.stderr, /CR.*line endings/);
  });

  test("yq fallback decodes and serializes non-ASCII UTF-8 manifests under a non-UTF-8 locale without PyYAML", () => {
    const dir = mkdtempSync(join(scratch, "winget-utf8-yq-"));
    const relDir = join(dir, "github-release");
    const manifestsDir = join(dir, "manifests");
    const outDirBlock = join(dir, "smoke-block");
    const outDirFlow = join(dir, "smoke-flow");
    const noYamlDir = join(dir, "no-yaml");
    mkdirSync(relDir);
    mkdirSync(noYamlDir);
    writeFileSync(
      join(noYamlDir, "yaml.py"),
      "raise ModuleNotFoundError(\"No module named 'yaml'\")\n",
    );

    const zipBytes = Buffer.from("fake-winget-utf8-zip-bytes");
    const hash = sha256(zipBytes);
    writeFileSync(join(relDir, "intentional-windows-x86_64.zip"), zipBytes);
    writeFileSync(
      join(relDir, "SHA256SUMS"),
      `${hash}  intentional-windows-x86_64.zip\n`,
    );

    const url =
      "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip";
    writeValidWingetManifests(manifestsDir, { version: "0.8.0", url, hash });

    const nonUtf8Env = {
      ...process.env,
      LC_ALL: "C",
      LANG: "C",
      PYTHONCOERCECLOCALE: "0",
      PYTHONUTF8: "0",
      PYTHONPATH: noYamlDir,
    };

    // Block-style installer manifest with non-ASCII UTF-8 DisplayName exercises yq parse_yaml_file.
    writeFileSync(
      join(manifestsDir, "WyrdCompany.Intentional.installer.yaml"),
      `PackageIdentifier: WyrdCompany.Intentional\nPackageVersion: 0.8.0\nInstallerType: zip\nNestedInstallerType: portable\nInstallers:\n  - Architecture: x64\n    InstallerUrl: ${url}\n    InstallerSha256: ${hash.toUpperCase()}\n    AppsAndFeaturesEntries:\n      - DisplayName: Ágil\nManifestType: installer\nManifestVersion: 1.6.0\n`,
      "utf8",
    );

    ok(
      "python3",
      [
        wingetPy,
        "validate",
        manifestsDir,
        "WyrdCompany.Intentional",
        "0.8.0",
        "0.8.0",
        "https://github.com",
        "wyrd-company/intentional",
        relDir,
      ],
      { env: nonUtf8Env },
    );
    const extracted = ok(
      "python3",
      [
        wingetPy,
        "installer-urls",
        join(manifestsDir, "WyrdCompany.Intentional.installer.yaml"),
      ],
      { env: nonUtf8Env },
    ).split(/\r?\n/);
    assert.deepEqual(extracted, [url]);

    ok(
      "python3",
      [
        smokePy,
        "rewrite-loopback",
        manifestsDir,
        outDirBlock,
        "http://127.0.0.1:45678",
        "0.8.0",
        "https://github.com",
        "wyrd-company/intentional",
      ],
      { env: nonUtf8Env },
    );
    const blockSmoke = readFileSync(
      join(outDirBlock, "WyrdCompany.Intentional.installer.yaml"),
      "utf8",
    );
    assert.match(blockSmoke, /DisplayName: Ágil/);
    assert.match(
      blockSmoke,
      /InstallerUrl: http:\/\/127\.0\.0\.1:45678\/intentional-windows-x86_64\.zip/,
    );
    assert.equal(blockSmoke.includes("github.com"), false);

    // Flow-style Installers entry forces dump_yaml_file via yq serialization as well as parse_yaml_file.
    writeFileSync(
      join(manifestsDir, "WyrdCompany.Intentional.installer.yaml"),
      `PackageIdentifier: WyrdCompany.Intentional\nPackageVersion: 0.8.0\nInstallerType: zip\nNestedInstallerType: portable\nInstallers: [{Architecture: x64, InstallerUrl: "${url}", InstallerSha256: "${hash.toUpperCase()}", AppsAndFeaturesEntries: [{DisplayName: "Ágil"}]}]\nManifestType: installer\nManifestVersion: 1.6.0\n`,
      "utf8",
    );
    ok(
      "python3",
      [
        smokePy,
        "rewrite-loopback",
        manifestsDir,
        outDirFlow,
        "http://127.0.0.1:45678",
        "0.8.0",
        "https://github.com",
        "wyrd-company/intentional",
      ],
      { env: nonUtf8Env },
    );
    const flowSmoke = readFileSync(
      join(outDirFlow, "WyrdCompany.Intentional.installer.yaml"),
      "utf8",
    );
    assert.match(flowSmoke, /DisplayName: Ágil/);
    assert.match(
      flowSmoke,
      /InstallerUrl: http:\/\/127\.0\.0\.1:45678\/intentional-windows-x86_64\.zip/,
    );
    assert.equal(flowSmoke.includes("github.com"), false);
  });
});

describe("publish/winget.sh pure Git + REST submission", () => {
  const rendered = applied(wingetBaseAnswers);
  const wingetSh = join(
    rendered.target,
    ".github/actions/intentional-release/publish/winget.sh",
  );

  test("syncs fork via merge-upstream, verifies HEAD blobs, pushes per-version branch, opens PR, and stays idempotent on retry", async () => {
    const work = mkdtempSync(join(scratch, "winget-pub-"));
    const upstreamBare = join(work, "upstream.git");
    const forkBare = join(work, "fork.git");
    const seed = join(work, "seed");
    const stagedDir = join(work, "staged");
    const bin = join(work, "bin");
    mkdirSync(bin);

    const zipBytes = Buffer.from("winget-public-asset");
    const hash = sha256(zipBytes);

    // Local HTTP server acting as the public GitHub Release download URL.
    const server = createServer((req, res) => {
      if (req.url === "/intentional-windows-x86_64.zip") {
        res.writeHead(200, { "Content-Length": String(zipBytes.length) });
        res.end(req.method === "HEAD" ? undefined : zipBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      ok("git", ["init", "--bare", "--quiet", upstreamBare]);
      ok("git", ["clone", "--quiet", upstreamBare, seed]);
      writeFileSync(join(seed, "README.md"), "# winget-pkgs\n");
      ok("git", ["add", "README.md"], { cwd: seed });
      ok("git", ["commit", "-m", "initial"], { cwd: seed });
      ok("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"], {
        cwd: seed,
      });
      ok("git", ["clone", "--bare", "--quiet", upstreamBare, forkBare]);

      writeValidWingetManifests(stagedDir, {
        version: "0.8.0",
        url: `http://127.0.0.1:${port}/intentional-windows-x86_64.zip`,
        hash,
      });

      const stateFile = join(work, "pr-state.json");
      writeFileSync(
        stateFile,
        JSON.stringify({ openPr: null, mergeUpstreamCalled: 0 }),
      );

      const ghStub = join(bin, "gh");
      writeFileSync(
        ghStub,
        `#!/usr/bin/env bash
set -euo pipefail
node - "${stateFile}" "$@" <<'NODE'
const fs = require("node:fs");
const [statePath, ...args] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const methodIdx = args.indexOf("--method");
const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";
const jqIdx = args.indexOf("--jq");
const jqExpr = jqIdx >= 0 ? args[jqIdx + 1] : null;
const endpoint = args.find((a) => a === "user" || a.startsWith("repos/"));
let out;
if (endpoint === "repos/microsoft/winget-pkgs-submission-test") {
  out = { default_branch: "main", name: "winget-pkgs-submission-test" };
} else if (endpoint === "user") {
  out = { login: "wyrd-winget-bot" };
} else if (endpoint === "repos/wyrd-winget-bot/winget-pkgs-submission-test") {
  out = { full_name: "wyrd-winget-bot/winget-pkgs-submission-test" };
} else if (endpoint === "repos/wyrd-winget-bot/winget-pkgs-submission-test/merge-upstream" && method === "POST") {
  state.mergeUpstreamCalled += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  out = { message: "Successfully fetched and fast-forwarded from upstream." };
} else if (endpoint?.startsWith("repos/microsoft/winget-pkgs-submission-test/pulls?")) {
  out = state.openPr ? [state.openPr] : [];
} else if (endpoint === "repos/microsoft/winget-pkgs-submission-test/pulls" && method === "POST") {
  state.openPr = { number: 101, html_url: "https://github.com/microsoft/winget-pkgs-submission-test/pull/101" };
  fs.writeFileSync(statePath, JSON.stringify(state));
  out = state.openPr;
} else {
  console.error("Unexpected gh api call:", args.join(" "));
  process.exit(1);
}
if (jqExpr === ".login") console.log(out.login);
else if (jqExpr === ".html_url") console.log(out.html_url);
else if (jqExpr === "first // empty") { if (out[0]) console.log(JSON.stringify(out[0])); }
else console.log(JSON.stringify(out));
NODE
`,
      );
      chmodSync(ghStub, 0o755);

      const commonEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        UPSTREAM_REPO: "microsoft/winget-pkgs-submission-test",
        PACKAGE_ID: "WyrdCompany.Intentional",
        VERSION: "0.8.0",
        RELEASE: "0.8.0",
        GITHUB_REPOSITORY: "wyrd-company/intentional",
        GH_TOKEN: "test-classic-pat",
        WINGET_UPSTREAM_GIT_URL: upstreamBare,
        WINGET_FORK_GIT_URL: forkBare,
      };

      const firstOut = await okAsync("bash", [wingetSh, stagedDir], {
        env: commonEnv,
      });
      assert.match(firstOut, /pull\/101/);
      const branch = "intentional-release/WyrdCompany.Intentional-0.8.0";
      const headOid = ok("git", [
        "ls-remote",
        forkBare,
        `refs/heads/${branch}`,
      ]).split(/\s+/)[0];
      assert.ok(headOid);

      // Retry with identical staged bytes must reuse PR #101 without touching the branch.
      const retryOut = await okAsync("bash", [wingetSh, stagedDir], {
        env: commonEnv,
      });
      assert.match(
        retryOut,
        /already holds the exact checked staged manifests/,
      );
      const headAfterRetry = ok("git", [
        "ls-remote",
        forkBare,
        `refs/heads/${branch}`,
      ]).split(/\s+/)[0];
      assert.equal(headAfterRetry, headOid);

      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      assert.equal(state.mergeUpstreamCalled, 2);

      // Quoted ARM64 InstallerUrl pointing at 404 must fail public probe before touching upstream/fork.
      writeFileSync(
        join(stagedDir, "WyrdCompany.Intentional.installer.yaml"),
        `PackageIdentifier: WyrdCompany.Intentional\nPackageVersion: 0.8.0\nInstallerType: zip\nNestedInstallerType: portable\nInstallers:\n  - Architecture: x64\n    InstallerUrl: http://127.0.0.1:${port}/intentional-windows-x86_64.zip\n    InstallerSha256: ${hash.toUpperCase()}\n  - Architecture: arm64\n    "InstallerUrl": "http://127.0.0.1:${port}/missing-arm64.zip"\n    InstallerSha256: ${hash.toUpperCase()}\nManifestType: installer\nManifestVersion: 1.6.0\n`,
      );
      const badArm64 = await runAsync("bash", [wingetSh, stagedDir], {
        env: commonEnv,
      });
      assert.notEqual(badArm64.status, 0);
      assert.match(
        badArm64.stdout + badArm64.stderr,
        /missing-arm64\.zip returned HTTP 404/,
      );

      // Upstream-first retry order: when upstream already holds identical manifests, winget.sh exits 0 WITHOUT calling merge-upstream or fork creation even if merge-upstream would fail with HTTP 409!
      writeValidWingetManifests(stagedDir, {
        version: "0.8.0",
        url: `http://127.0.0.1:${port}/intentional-windows-x86_64.zip`,
        hash,
      });
      const manifestRelDir = "manifests/w/WyrdCompany/Intentional/0.8.0";
      mkdirSync(join(seed, manifestRelDir), { recursive: true });
      for (const file of [
        "WyrdCompany.Intentional.yaml",
        "WyrdCompany.Intentional.locale.en-US.yaml",
        "WyrdCompany.Intentional.installer.yaml",
      ]) {
        writeFileSync(
          join(seed, manifestRelDir, file),
          readFileSync(join(stagedDir, file)),
        );
      }
      ok("git", ["add", manifestRelDir], { cwd: seed });
      ok("git", ["commit", "-m", "merge 0.8.0 upstream"], { cwd: seed });
      ok("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"], {
        cwd: seed,
      });

      // Replace gh stub so any fork or merge-upstream call fails with HTTP 409.
      writeFileSync(
        ghStub,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"repos/microsoft/winget-pkgs-submission-test"* && "$*" != *"forks"* && "$*" != *"pulls"* ]]; then
  echo '{"default_branch":"main","name":"winget-pkgs-submission-test"}'
  exit 0
fi
echo "HTTP 409 Conflict: fork operation must not be called when upstream already has exact/newer version ($*)" >&2
exit 1
`,
      );
      chmodSync(ghStub, 0o755);

      const alreadyUpstreamOut = await okAsync("bash", [wingetSh, stagedDir], {
        env: commonEnv,
      });
      assert.match(
        alreadyUpstreamOut,
        /already holds identical WinGet manifests/,
      );
    } finally {
      server.close();
    }
  });
});
