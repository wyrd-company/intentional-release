import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
} from "./fixtures/release-chain/render.mjs";

const gitHome = mkdtempSync(join(scratch, "choco-git-home-"));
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
const sha512Base64 = (data) =>
  createHash("sha512").update(data).digest("base64");

const chocoBaseAnswers = {
  release_model: intentionalModel,
  ...intentionalAnswers,
  targets: ["github-release", "chocolatey"],
  chocolatey_packages: ["intentional intentional --version"],
  chocolatey_build_recipe: "./.github/actions/chocolatey-package",
};

const makeZip = (destPath, files) => {
  ok("python3", [
    "-c",
    `
import json, sys, zipfile
dest = sys.argv[1]
entries = json.loads(sys.argv[2])
with zipfile.ZipFile(dest, "w") as zf:
    for name, content in entries.items():
        zf.writestr(name, content.encode("utf-8"))
`,
    destPath,
    JSON.stringify(files),
  ]);
};

const odataEntryXml = ({
  id,
  version,
  isApproved,
  packageStatus,
  packageSubmittedStatus = "Ready",
  packageHash = "",
  packageHashAlgorithm = "SHA512",
  contentSrc = "",
}) => `<?xml version="1.0" encoding="utf-8"?>
<entry xmlns="http://www.w3.org/2005/Atom" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices">
  ${contentSrc ? `<content type="application/zip" src="${contentSrc}" />` : ""}
  <m:properties>
    <d:Id>${id}</d:Id>
    <d:Version>${version}</d:Version>
    <d:IsApproved m:type="Edm.Boolean">${isApproved}</d:IsApproved>
    <d:PackageStatus>${packageStatus}</d:PackageStatus>
    <d:PackageSubmittedStatus>${packageSubmittedStatus}</d:PackageSubmittedStatus>
    <d:PackageHash>${packageHash}</d:PackageHash>
    <d:PackageHashAlgorithm>${packageHashAlgorithm}</d:PackageHashAlgorithm>
  </m:properties>
</entry>`;

const odataFeedXml = (entries) => `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices">
${entries.map((e) => e.replace(/^<\?xml[^>]*\?>\s*/, "")).join("\n")}
</feed>`;

describe("chocolatey interview guards and workflow rendering", () => {
  test("stops when github-release is missing, no Windows build exists, or duplicate case-insensitive package IDs are given", () => {
    const noRelease = render({ ...chocoBaseAnswers, targets: ["chocolatey"] });
    assert.equal(noRelease.result.status, "ended");
    assert.equal(noRelease.result.kind, "stop");
    assert.match(noRelease.result.label, /GitHub Release target/);

    const noWindows = render({
      ...chocoBaseAnswers,
      github_release_builds: ["linux-x86_64 ubuntu-latest"],
      github_release_archives: [],
    });
    assert.equal(noWindows.result.status, "ended");
    assert.equal(noWindows.result.kind, "stop");
    assert.match(noWindows.result.label, /Windows build/);

    const dupIds = render({
      ...chocoBaseAnswers,
      chocolatey_packages: [
        "Intentional intentional --version",
        "intentional intentional --version",
      ],
    });
    assert.equal(dupIds.result.status, "ended");
    assert.equal(dupIds.result.kind, "stop");
    assert.match(dupIds.result.label, /more than once/);
  });

  test("renders collect-archives -> build-chocolatey -> prepare handoff, environment binding on github-environment, and rehearsal jobs", () => {
    const rendered = applied({
      ...chocoBaseAnswers,
      approval: true,
      approval_path: "github-environment",
      approval_environment: "production",
    });
    const plan = rendered.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.targets.chocolatey, {
      kind: "chocolatey",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        registry: "https://community.chocolatey.org/api/v2/",
        packages: ["intentional"],
      },
    });

    const buildWf = workflowOf(rendered, "build.yml");
    assert.ok(buildWf.jobs["collect-archives"]);
    assert.ok(buildWf.jobs["build-chocolatey"]);
    assert.deepEqual(buildWf.jobs["collect-archives"].needs, [
      "describe",
      "build",
    ]);
    assert.deepEqual(buildWf.jobs["build-chocolatey"].needs, [
      "describe",
      "collect-archives",
    ]);
    assert.equal(buildWf.jobs["build-chocolatey"]["runs-on"], "windows-latest");
    // Explicit named release-files-<build> downloads, never a wildcard.
    const collectStepNames = buildWf.jobs["collect-archives"].steps
      .filter((s) => s.uses?.startsWith("actions/download-artifact"))
      .map((s) => s.with.name);
    assert.ok(collectStepNames.length > 0);
    assert.ok(
      collectStepNames.every(
        (n) => n.startsWith("release-files-") && !n.includes("*"),
      ),
    );
    // Prepare downloads collected-github-release and chocolatey-build gated on env.TARGETS.
    assert.ok(buildWf.jobs.prepare.needs.includes("collect-archives"));
    assert.ok(buildWf.jobs.prepare.needs.includes("build-chocolatey"));
    const prepareDownloadCollected = buildWf.jobs.prepare.steps.find(
      (s) => s.with?.name === "collected-github-release",
    );
    const prepareDownloadChoco = buildWf.jobs.prepare.steps.find(
      (s) => s.with?.name === "chocolatey-build",
    );
    assert.equal(
      prepareDownloadCollected.if,
      "contains(fromJSON(env.TARGETS), 'github-release')",
    );
    assert.equal(
      prepareDownloadChoco.if,
      "contains(fromJSON(env.TARGETS), 'chocolatey')",
    );

    // publish-chocolatey.yml binds publish job to approval environment on github-environment.
    const publishWf = workflowOf(rendered, "publish-chocolatey.yml");
    assert.equal(publishWf.jobs.download["runs-on"], "ubuntu-latest");
    assert.deepEqual(publishWf.jobs.download.permissions, { contents: "read" });
    assert.equal(publishWf.jobs.publish["runs-on"], "windows-latest");
    assert.equal(publishWf.jobs.publish.environment, "production");
    assert.deepEqual(publishWf.jobs.publish.permissions, { contents: "read" });

    // windows-imports action is rendered even when github_release_archives is empty.
    const noArchiveRender = applied({
      ...chocoBaseAnswers,
      github_release_archives: [],
    });
    assert.ok(
      filesIn(noArchiveRender.target).includes(
        ".github/actions/intentional-release/windows-imports/index.mjs",
      ),
    );

    const rehearseWf = workflowOf(rendered, "rehearse.yml");
    assert.ok(rehearseWf.jobs["chocolatey-pack"]);
    assert.ok(rehearseWf.jobs.chocolatey);

    const setup = setupList(rendered.result).join("\n");
    assert.match(setup, /CHOCOLATEY_API_KEY/);
  });
});

describe("builds/chocolatey.py embedded-binary package validation", () => {
  const rendered = applied(chocoBaseAnswers);
  const chocoPy = join(
    rendered.target,
    ".github/actions/intentional-release/builds/chocolatey.py",
  );
  const importsJs = join(
    rendered.target,
    ".github/actions/intentional-release/windows-imports/index.mjs",
  );

  const nuspecXml = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2015/06/nuspec.xsd">
  <metadata>
    <id>intentional</id>
    <version>0.8.0</version>
    <authors>Wyrd Company</authors>
    <description>Release versioning CLI</description>
    <projectUrl>https://intentional.foo</projectUrl>
    <licenseUrl>https://github.com/wyrd-company/intentional/blob/main/LICENSE</licenseUrl>
  </metadata>
</package>`;

  test("accepts valid embedded-binary .nupkg and rejects runtime download helpers and unverified binaries", () => {
    const dir = mkdtempSync(join(scratch, "choco-val-"));
    const relDir = join(dir, "github-release");
    const outDir = join(dir, "out");
    mkdirSync(relDir);
    mkdirSync(outDir);

    const zipPath = join(relDir, "intentional-windows-x86_64.zip");
    makeZip(zipPath, { "README.txt": "embedded tool bundle\n" });
    const embeddedZipBytes = readFileSync(zipPath);
    const zipHash = sha256(embeddedZipBytes);
    writeFileSync(
      join(relDir, "SHA256SUMS"),
      `${zipHash}  intentional-windows-x86_64.zip\n`,
    );

    const makeZipWithBinary = (destPath, files) => {
      ok("python3", [
        "-c",
        `
import base64, json, sys, zipfile
dest = sys.argv[1]
entries = json.loads(sys.argv[2])
with zipfile.ZipFile(dest, "w") as zf:
    for name, payload in entries.items():
        if isinstance(payload, dict) and "b64" in payload:
            zf.writestr(name, base64.b64decode(payload["b64"]))
        else:
            zf.writestr(name, payload.encode("utf-8"))
`,
        destPath,
        JSON.stringify(files),
      ]);
    };

    const nupkg = join(outDir, "intentional.0.8.0.nupkg");
    makeZipWithBinary(nupkg, {
      "intentional.nuspec": nuspecXml,
      "tools/LICENSE.txt": "MIT License\n",
      "tools/VERIFICATION.txt": `Download: https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip\nSHA-256: ${zipHash}\n`,
      "tools/intentional-windows-x86_64.zip": {
        b64: embeddedZipBytes.toString("base64"),
      },
      "tools/chocolateyinstall.ps1":
        "# Embedded install script\nGet-ChocolateyUnzip -FileFullPath $zip -Destination $toolsDir\n",
    });

    ok("python3", [
      chocoPy,
      "validate",
      outDir,
      "0.8.0",
      JSON.stringify(["intentional"]),
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
      importsJs,
    ]);

    // Reject runtime download helper in tools/*.ps1.
    makeZipWithBinary(nupkg, {
      "intentional.nuspec": nuspecXml,
      "tools/LICENSE.txt": "MIT License\n",
      "tools/VERIFICATION.txt": `Download: https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip\nSHA-256: ${zipHash}\n`,
      "tools/intentional-windows-x86_64.zip": {
        b64: embeddedZipBytes.toString("base64"),
      },
      "tools/chocolateyinstall.ps1":
        "Install-ChocolateyZipPackage -PackageName intentional -Url https://example.com/a.zip\n",
    });
    const helperRes = run("python3", [
      chocoPy,
      "validate",
      outDir,
      "0.8.0",
      JSON.stringify(["intentional"]),
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
      importsJs,
    ]);
    assert.notEqual(helperRes.status, 0);
    assert.match(helperRes.stderr, /forbidden runtime remote download helper/);

    // Reject embedded binary not matching SHA256SUMS.
    makeZip(nupkg, {
      "intentional.nuspec": nuspecXml,
      "tools/LICENSE.txt": "MIT License\n",
      "tools/VERIFICATION.txt": `Download: https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip\nSHA-256: ${sha256("other")}\n`,
      "tools/intentional-windows-x86_64.zip": "other",
    });
    const unverifiedRes = run("python3", [
      chocoPy,
      "validate",
      outDir,
      "0.8.0",
      JSON.stringify(["intentional"]),
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
      importsJs,
    ]);
    assert.notEqual(unverifiedRes.status, 0);
    assert.match(
      unverifiedRes.stderr,
      /does not match any verified staged GitHub Release/,
    );
  });
});

describe("publish/chocolatey.py OData v2 classifiers and strict precedence", () => {
  const rendered = applied(chocoBaseAnswers);
  const odataPy = join(
    rendered.target,
    ".github/actions/intentional-release/publish/chocolatey.py",
  );

  test("enforces exact-version strict precedence (1)-(4), Exempted released vs pending classifier, 409 fail-closed, and 403 diagnosis", async () => {
    const dir = mkdtempSync(join(scratch, "choco-odata-"));
    const nupkg = join(dir, "intentional.0.8.0.nupkg");
    makeZip(nupkg, { "intentional.nuspec": "<package/>", "tools/a.txt": "ok" });
    const rawNupkg = readFileSync(nupkg);
    const matchingSha512 = sha512Base64(rawNupkg);

    let routeHandler = () => ({ status: 404, body: "" });
    const server = createServer((req, res) => {
      const result = routeHandler(req.url);
      res.writeHead(result.status, {
        "Content-Type": result.contentType ?? "application/atom+xml",
      });
      res.end(result.body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/v2/`;

    try {
      // (1) HTTP 404 -> push; with --on-conflict -> fail closed.
      routeHandler = () => ({ status: 404, body: "" });
      assert.equal(
        await okAsync(
          "python3",
          [odataPy, "check-version", "intentional", "0.8.0", nupkg],
          { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
        ),
        "push",
      );
      const conflict404 = await runAsync(
        "python3",
        [
          odataPy,
          "check-version",
          "intentional",
          "0.8.0",
          nupkg,
          "--on-conflict",
        ],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(conflict404.status, 0);
      assert.match(conflict404.stderr, /HTTP 409 Conflict/);

      // (2) Terminal PackageStatus (Rejected/Deleted) fails FIRST even if IsApproved=true!
      routeHandler = () => ({
        status: 200,
        body: odataEntryXml({
          id: "intentional",
          version: "0.8.0",
          isApproved: "true",
          packageStatus: "Rejected",
        }),
      });
      const terminalRes = await runAsync(
        "python3",
        [odataPy, "check-version", "intentional", "0.8.0", nupkg],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(terminalRes.status, 0);
      assert.match(terminalRes.stderr, /terminal PackageStatus=Rejected/);

      // (3) IsApproved=true downloads and verifies bytes -> skip on match, fail on mismatch.
      routeHandler = (url) => {
        if (url.includes("/package/")) {
          return {
            status: 200,
            contentType: "application/octet-stream",
            body: rawNupkg,
          };
        }
        return {
          status: 200,
          body: odataEntryXml({
            id: "intentional",
            version: "0.8.0",
            isApproved: "true",
            packageStatus: "Approved",
            contentSrc: `${baseUrl}package/intentional/0.8.0`,
          }),
        };
      };
      assert.equal(
        await okAsync(
          "python3",
          [odataPy, "check-version", "intentional", "0.8.0", nupkg],
          { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
        ),
        "skip",
      );

      // Recompressed ZIP with identical entries but differing whole-archive SHA-256 must fail closed on BOTH IsApproved=true and HTTP 409!
      const recompressedNupkg = join(
        dir,
        "intentional.0.8.0.recompressed.nupkg",
      );
      ok("python3", [
        "-c",
        `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("intentional.nuspec", b"<package/>")
    zf.writestr("tools/a.txt", b"ok")
`,
        recompressedNupkg,
      ]);
      const recompressedBuf = readFileSync(recompressedNupkg);
      assert.notEqual(sha256(recompressedBuf), sha256(rawNupkg));
      routeHandler = (url) => {
        if (url.includes("/package/")) {
          return {
            status: 200,
            contentType: "application/octet-stream",
            body: recompressedBuf,
          };
        }
        return {
          status: 200,
          body: odataEntryXml({
            id: "intentional",
            version: "0.8.0",
            isApproved: "true",
            packageStatus: "Approved",
            contentSrc: `${baseUrl}package/intentional/0.8.0`,
          }),
        };
      };
      const recompressedApproved = await runAsync(
        "python3",
        [odataPy, "check-version", "intentional", "0.8.0", nupkg],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(recompressedApproved.status, 0);
      assert.match(recompressedApproved.stderr, /different \.nupkg bytes/);

      const recompressedConflict = await runAsync(
        "python3",
        [
          odataPy,
          "check-version",
          "intentional",
          "0.8.0",
          nupkg,
          "--on-conflict",
        ],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(recompressedConflict.status, 0);
      assert.match(recompressedConflict.stderr, /different \.nupkg bytes/);

      // (4) IsApproved=false with Exempted or Submitted: skips ONLY when SHA-512 matches, fails on mismatch, fails closed on --on-conflict without hash.
      routeHandler = () => ({
        status: 200,
        body: odataEntryXml({
          id: "intentional",
          version: "0.8.0",
          isApproved: "false",
          packageStatus: "Exempted",
          packageSubmittedStatus: "Waiting",
          packageHash: matchingSha512,
        }),
      });
      assert.equal(
        await okAsync(
          "python3",
          [odataPy, "check-version", "intentional", "0.8.0", nupkg],
          { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
        ),
        "skip",
      );

      routeHandler = () => ({
        status: 200,
        body: odataEntryXml({
          id: "intentional",
          version: "0.8.0",
          isApproved: "false",
          packageStatus: "Submitted",
          packageHash: "",
        }),
      });
      assert.equal(
        await okAsync(
          "python3",
          [odataPy, "check-version", "intentional", "0.8.0", nupkg],
          { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
        ),
        "push",
      );
      const conflictNoProof = await runAsync(
        "python3",
        [
          odataPy,
          "check-version",
          "intentional",
          "0.8.0",
          nupkg,
          "--on-conflict",
        ],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(conflictNoProof.status, 0);
      assert.match(conflictNoProof.stderr, /Failing closed/);

      // Smoke precheck & 403 classifier: Exempted (like tuvora 1.19.0) counts as released!
      routeHandler = () => ({
        status: 200,
        body: odataFeedXml([
          odataEntryXml({
            id: "intentional",
            version: "0.7.0",
            isApproved: "false",
            packageStatus: "Exempted",
            packageSubmittedStatus: "Waiting",
          }),
        ]),
      });
      await okAsync(
        "python3",
        [odataPy, "smoke-precheck", "intentional", "0.8.0", "intentional"],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );

      const diagAmbiguousWithReleased = await runAsync(
        "python3",
        [odataPy, "diagnose-403", "intentional", "0.8.0", "intentional"],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(diagAmbiguousWithReleased.status, 0);
      assert.match(diagAmbiguousWithReleased.stderr, /Ambiguous HTTP 403/);

      // Smoke precheck & 403 classifier: zero released + Submitted -> blocks smoke & confirms lock on 403!
      routeHandler = () => ({
        status: 200,
        body: odataFeedXml([
          odataEntryXml({
            id: "intentional",
            version: "0.7.0",
            isApproved: "false",
            packageStatus: "Submitted",
          }),
        ]),
      });
      const smokeBlocked = await runAsync(
        "python3",
        [odataPy, "smoke-precheck", "intentional", "0.8.0", "intentional"],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(smokeBlocked.status, 0);
      assert.match(smokeBlocked.stderr, /actively pending submission/);

      const diagConfirmed = await runAsync(
        "python3",
        [odataPy, "diagnose-403", "intentional", "0.8.0", "intentional"],
        { env: { CHOCOLATEY_ODATA_URL: baseUrl } },
      );
      assert.notEqual(diagConfirmed.status, 0);
      assert.match(
        diagConfirmed.stderr,
        /Confirmed first-package Chocolatey moderation lock/,
      );
    } finally {
      server.close();
    }
  });
});
