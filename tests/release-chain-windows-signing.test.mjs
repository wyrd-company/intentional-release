// Windows signing: where the signing job stands in the build, who can enter
// it, and what the scripts do with archives, manifests and signatures.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  addRepositoryActions,
  everyTargetAnswers,
  jobsWithSteps,
  renderedWorkflows,
} from "./fixtures/release-chain/platform.mjs";
import {
  actionlint,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const windows = "x86_64-pc-windows-msvc";
const signing = {
  ...everyTargetAnswers,
  windows_signing: "azure-trusted-signing",
  windows_signing_endpoint: "https://eus.codesigning.azure.net/",
  windows_signing_account: "wyrd-signing",
  windows_signing_certificate_profile: "wyrd-public",
  windows_signing_publisher_cn: "Wyrd Company",
};
// npm packages the release's own programs, so build-npm reads the archives.
const fromBuilds = {
  ...signing,
  npm_from_release: false,
  npm_build_recipe: "./.github/actions/build-npm",
  npm_from_builds: true,
};
const renders = new Map();
const rendered = (answers = signing) => {
  if (!renders.has(answers)) renders.set(answers, renderedWorkflows(answers));
  return renders.get(answers);
};
const jobs = (file, answers) => rendered(answers).workflows[file].jobs;
const downloads = (job) =>
  job.steps
    .filter(({ uses }) => uses?.startsWith("actions/download-artifact@"))
    .map(({ with: { name } }) => name);
const uploads = (job) =>
  job.steps
    .filter(({ uses }) => uses?.startsWith("actions/upload-artifact@"))
    .map(({ with: { name } }) => name);

// Whether GitHub runs a job, given each needed job's result and the release's
// targets. A condition with no status function also needs every job's success.
const runs = (job, results, targets) => {
  const needs = Object.fromEntries(
    [job.needs].flat().map((id) => [
      id,
      {
        result: results[id] ?? "success",
        outputs: { targets: JSON.stringify(targets) },
      },
    ]),
  );
  const status = /cancelled\(\)|failure\(\)|always\(\)/.test(job.if ?? "");
  if (
    !status &&
    Object.values(needs).some(({ result }) => result !== "success")
  )
    return false;
  return new Function(
    "needs",
    "contains",
    "fromJSON",
    "cancelled",
    `return ${job.if.replace(/needs\.([a-z-]+)/g, 'needs["$1"]')}`,
  )(
    needs,
    (list, item) => list.includes(item),
    JSON.parse,
    () => false,
  );
};

describe("the signing job", () => {
  test("is rendered only when it is chosen", () => {
    const { workflows, target } = rendered(everyTargetAnswers);
    const text = JSON.stringify(workflows);
    assert.doesNotMatch(text, /sign-windows|azure|codesigning|signing/i);
    assert.deepEqual(
      readdirSync(
        join(target, ".github/actions/intentional-release/builds"),
      ).filter((name) => /sign/.test(name)),
      [],
    );
  });

  test("holds only a read token and the OIDC token, in its own environment", () => {
    const job = jobs("build.yml")["sign-windows"];
    assert.equal(job["runs-on"], "windows-latest");
    assert.equal(job.environment, "windows-signing");
    assert.deepEqual(job.permissions, {
      contents: "read",
      "id-token": "write",
    });
    const [checkout] = job.steps;
    assert.deepEqual(checkout.with, {
      "persist-credentials": false,
      "sparse-checkout": ".github/actions/intentional-release",
    });
    // It runs no action of the repository's own, only pinned ones.
    for (const { uses } of job.steps.filter((step) => step.uses)) {
      assert.match(uses, /^(actions|azure)\/[a-z-]+@[0-9a-f]{40}$/);
    }
    assert.doesNotMatch(JSON.stringify(job), /secrets\./);
    // No other job of the chain enters its environment, so no other job's
    // OIDC token has the subject Azure compares.
    const entering = jobsWithSteps(rendered())
      .filter(([, , { environment }]) =>
        JSON.stringify(environment ?? "").includes("windows-signing"),
      )
      .map(([file, id]) => `${file} ${id}`);
    assert.deepEqual(entering, ["build.yml sign-windows"]);
    assert.equal(jobs("build.yml").stage.environment, undefined);
  });

  test("signs exactly the programs it found, with a timestamp and no cached tools", () => {
    const { with: inputs } = jobs("build.yml")["sign-windows"].steps.find(
      ({ uses }) => uses?.startsWith("azure/artifact-signing-action@"),
    );
    assert.deepEqual(inputs, {
      endpoint: "https://eus.codesigning.azure.net/",
      "signing-account-name": "wyrd-signing",
      "certificate-profile-name": "wyrd-public",
      "files-catalog": "${{ runner.temp }}/signing/catalog.txt",
      "file-digest": "SHA256",
      "timestamp-rfc3161": "http://timestamp.acs.microsoft.com",
      "timestamp-digest": "SHA256",
      "cache-dependencies": "false",
    });
  });

  test("comes before every job that reads the builds' files", () => {
    for (const [answers, readers] of [
      [signing, ["collect-archives"]],
      [fromBuilds, ["collect-archives", "build-npm"]],
      [{ ...signing, targets: ["github-release"] }, ["prepare"]],
    ]) {
      const build = jobs("build.yml", answers);
      for (const reader of readers) {
        const names = downloads(build[reader]);
        assert.ok(names.includes(`signed-release-files-${windows}`), reader);
        assert.ok(!names.includes(`release-files-${windows}`), reader);
        assert.ok(names.includes("release-files-x86_64-unknown-linux-gnu"));
        assert.ok(build[reader].needs.includes("sign-windows"), reader);
      }
      assert.deepEqual(uploads(build["sign-windows"]), [
        `signed-release-files-${windows}`,
        "windows-signing-manifest",
      ]);
    }
  });

  test("stops the release when it fails, and is skipped with its builds", () => {
    const build = jobs("build.yml", fromBuilds);
    const release = ["github-release", "npm"];
    const readers = ["collect-archives", "build-npm", "prepare"];
    const running = (results, targets) =>
      readers.filter((id) => runs(build[id], results, targets));
    assert.deepEqual(running({}, release), readers);
    assert.deepEqual(running({ "sign-windows": "failure" }, release), []);
    assert.deepEqual(running({ "sign-windows": "cancelled" }, release), []);
    assert.deepEqual(
      running({ build: "failure", "sign-windows": "skipped" }, release),
      [],
    );
    // A release of another unit builds and signs nothing.
    const skipped = Object.fromEntries(
      build.prepare.needs
        .filter((id) => id !== "describe")
        .map((id) => [id, "skipped"]),
    );
    assert.deepEqual(running(skipped, ["npm"]), ["build-npm", "prepare"]);
    assert.equal(runs(build["sign-windows"], {}, ["npm"]), false);
  });

  test("signs the builds it is given, and by default each Windows build", () => {
    const builds = {
      github_release_builds: [
        "linux ubuntu-latest",
        "win-x64 windows-latest",
        "win-arm64 windows-latest windows-11-arm",
        "win-cross ubuntu-latest windows-2025",
        "win-wine windows-latest ubuntu-latest",
      ],
      github_release_archives: [],
    };
    const signed = (answers) =>
      JSON.parse(
        renderedWorkflows({ ...signing, ...builds, ...answers }).workflows[
          "build.yml"
        ].jobs["sign-windows"].env.BUILDS,
      );
    assert.deepEqual(signed({}), [
      "win-x64",
      "win-arm64",
      "win-cross",
      "win-wine",
    ]);
    assert.deepEqual(signed({ windows_signing_builds: ["win-x64"] }), [
      "win-x64",
    ]);
  });

  test("passes actionlint with every target", () => {
    const run = rendered(fromBuilds);
    addRepositoryActions(run);
    mkdirSync(join(run.target, ".github/actions/build-npm"));
    writeFileSync(
      join(run.target, ".github/actions/build-npm/action.yml"),
      `name: Build
description: Stands in for the repository's npm build action.
inputs:
  version: { description: v, required: true }
  output-directory: { description: o, required: true }
  files-directory: { description: f }
runs: { using: composite, steps: [] }
`,
    );
    actionlint(run.target);
  });
});

describe("the signature check in the smoke tests", () => {
  test("covers every signed build on Windows, without credentials", () => {
    const job = jobs("smoke.yml")["verify-windows-signatures"];
    assert.equal(job["runs-on"], "windows-latest");
    assert.equal(job.if, "needs.download.outputs.target == 'github-release'");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.doesNotMatch(JSON.stringify(job), /azure|vars\.|secrets\./i);
    assert.deepEqual(downloads(job), [
      "smoke-files-github-release",
      "windows-signing-manifest",
    ]);
    const match = job.steps.find(({ env }) => env?.STAGED);
    assert.deepEqual(JSON.parse(match.env.BUILDS), [windows]);
    assert.equal(match.env.STAGED, "${{ inputs.staged }}");
    assert.equal(job.steps.at(-1).env.PUBLISHER, "Wyrd Company");
  });

  test("is left out of the rehearsal, which says so", () => {
    const { workflows } = rendered();
    const text = JSON.stringify(workflows["rehearse.yml"]);
    assert.match(text, /::notice::A rehearsal runs a pull request's code/);
    assert.doesNotMatch(text, /azure|id-token|check-signatures/i);
    assert.doesNotMatch(
      JSON.stringify(rendered(everyTargetAnswers).workflows["rehearse.yml"]),
      /::notice::A rehearsal/,
    );
  });
});

describe("the signing interview", () => {
  const outcome = (answers) => render({ ...signing, ...answers }).result;

  test("stops on builds it cannot sign and shared environments", () => {
    for (const [answers, label] of [
      [{ windows_signing_builds: [] }, /No build is named for signing/],
      [
        { windows_signing_builds: ["x86_64-unknown-linux-gnu"] },
        /not a Windows build/,
      ],
      [{ windows_signing_builds: [windows, windows] }, /more than once/],
      [{ windows_signing_environment: "Production" }, /environment/],
      [
        {
          approval: true,
          approval_environment: "gate",
          windows_signing_environment: "gate",
        },
        /environment/,
      ],
      [
        {
          deploy_target: "cloudflare-worker",
          cloudflare_worker_unit: "intentional",
          cloudflare_worker_verify: "./verify",
          environments: "staging production",
          windows_signing_environment: "staging",
        },
        /environment/,
      ],
    ]) {
      const result = outcome(answers);
      assert.equal(result.kind, "stop", JSON.stringify(result).slice(0, 400));
      assert.match(result.label, label);
    }
  });

  test("refuses endpoints and names that are not Azure's", () => {
    for (const [question, value] of [
      ["windows_signing", "pfx"],
      ["windows_signing_endpoint", "http://eus.codesigning.azure.net/"],
      ["windows_signing_endpoint", "https://codesigning.example.com/"],
      ["windows_signing_account", "a b"],
      ["windows_signing_certificate_profile", "x"],
      ["windows_signing_environment", "one:two"],
    ]) {
      const result = outcome({ [question]: value });
      assert.notEqual(result.status, "applied", `${question}: ${value}`);
      assert.match(JSON.stringify(result.errors), new RegExp(question));
    }
  });

  test("is not asked without a Windows build", () => {
    const { result } = renderedWorkflows({
      ...everyTargetAnswers,
      targets: ["github-release"],
      github_release_builds: ["linux ubuntu-latest"],
      github_release_archives: [],
    });
    assert.equal(result.status, "applied");
  });

  test("lists the Azure and GitHub setup", () => {
    const text = setupList(rendered().result).join("\n");
    for (const part of [
      /certificate profile wyrd-public/,
      /GitHub environment windows-signing for the signing job alone/,
      /private or internal one needs GitHub Pro, Team or Enterprise/,
      /AZURE_SIGNING_CLIENT_ID, AZURE_SIGNING_TENANT_ID and AZURE_SIGNING_SUBSCRIPTION_ID/,
      /repo:OWNER\/REPO:environment:windows-signing; repository_id/,
      /build\.yml@refs\/tags\/\*/,
    ])
      assert.match(text, part);
    assert.doesNotMatch(
      setupList(rendered(everyTargetAnswers).result).join("\n"),
      /Artifact Signing/,
    );
  });
});

describe("windows-signing.py", () => {
  const builds = join(
    rendered().target,
    ".github/actions/intentional-release/builds",
  );
  const python = (args, { env, input } = {}) =>
    spawnSync("python3", args, {
      input,
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env },
    });
  const script = (args, env) =>
    python([join(builds, "windows-signing.py"), ...args], { env });
  const ok = (result) => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const refused = (result, message) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, message);
    assert.equal(result.stderr, "");
  };
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");

  // Writes archives with entries that say what they hold, as [name, content,
  // mode], where a mode of "link" is a symbolic link to the content.
  const archive = (path, entries) =>
    ok(
      python(
        [
          "-c",
          `
import io, json, sys, tarfile, zipfile
path, entries = json.load(sys.stdin)
if path.endswith(".zip"):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.comment = b"made by a build"
        for name, content, mode in entries:
            i = zipfile.ZipInfo(name, (2024, 5, 6, 7, 8, 10)); i.compress_type = zipfile.ZIP_DEFLATED; i.create_system = 3
            i.external_attr = ((0o120777 if mode == "link" else 0o40755 if name.endswith("/") else mode | 0o100000) << 16)
            z.writestr(i, content)
else:
    with tarfile.open(path, "w:gz", format=tarfile.GNU_FORMAT) as t:
        for name, content, mode in entries:
            i = tarfile.TarInfo(name.rstrip("/")); i.mtime = 1714979290; i.uname = "builder"
            if mode == "link": i.type = tarfile.SYMTYPE; i.linkname = content; t.addfile(i); continue
            if name.endswith("/"): i.type = tarfile.DIRTYPE; i.mode = 0o755; t.addfile(i); continue
            i.mode = mode; i.size = len(content.encode()); t.addfile(i, io.BytesIO(content.encode()))
`,
        ],
        { input: JSON.stringify([path, entries]) },
      ),
    );
  // What an archive holds, as [name, mode, time, content].
  const listing = (path) =>
    JSON.parse(
      ok(
        python([
          "-c",
          `
import json, sys, tarfile, zipfile
path = sys.argv[1]
if path.endswith(".zip"):
    z = zipfile.ZipFile(path); assert z.testzip() is None
    rows = [[i.filename, i.external_attr >> 16 & 0o777, list(i.date_time), z.read(i).decode()] for i in z.infolist()] + [z.comment.decode()]
else:
    t = tarfile.open(path)
    rows = [[i.name, i.mode, i.mtime, t.extractfile(i).read().decode() if i.isreg() else ""] for i in t]
print(json.dumps(rows))
`,
          path,
        ]),
      ),
    );

  const long = `${"deep/".repeat(30)}tool.exe`;
  const project = (files) => {
    const root = mkdtempSync(join(scratch, "signing-"));
    const unsigned = join(root, "unsigned", "win");
    mkdirSync(unsigned, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      if (Array.isArray(content)) archive(join(unsigned, name), content);
      else writeFileSync(join(unsigned, name), content);
    }
    const at = (...path) => join(root, ...path);
    const env = { BUILDS: '["win"]' };
    return {
      at,
      extract: () => script(["extract", at("unsigned"), at("work")], env),
      // Stands in for Azure: a signed program is its bytes and a signature.
      sign: () => {
        for (const file of readFileSync(at("work/catalog.txt"), "utf8")
          .trim()
          .split("\n"))
          writeFileSync(at("work", file), "\nSIGNED", { flag: "a" });
      },
      repack: (folder = "signed") =>
        script(
          [
            "repack",
            at("unsigned"),
            at("work"),
            at(folder),
            at(folder, "..", `${folder}.json`),
          ],
          env,
        ),
      match: ({ staged = {}, builds: names = '["win"]' } = {}) => {
        const folder = at("staged");
        mkdirSync(folder, { recursive: true });
        cpSync(at("signed/win"), folder, { recursive: true });
        const files = readdirSync(folder).map((name) => ({
          name,
          sha256: sha256(readFileSync(join(folder, name))),
        }));
        for (const [name, content] of Object.entries(staged))
          writeFileSync(join(folder, name), content);
        return script(
          ["match", folder, at("signed.json"), mkdtempSync(at("match-"))],
          {
            BUILDS: names,
            STAGED: JSON.stringify({
              targets: { "github-release": { files } },
            }),
          },
        );
      },
    };
  };
  const files = {
    "app-windows.zip": [
      ["app/", "", 0],
      ["app/README.md", "read me", 0o644],
      ["app/App.EXE", "program", 0o755],
      ["app/lib.dll", "library", 0o644],
      ["app/run.sh", "script", 0o755],
    ],
    "app-windows.tar.gz": [
      ["./app/", "", 0],
      [`./app/${long}`, "deep program", 0o755],
      ["./app/naïve.txt", "text", 0o600],
    ],
    "setup.msi": "installer",
    "docs.zip": [["guide.md", "guide", 0o644]],
    "notes.txt": "notes",
  };

  test("signs programs on their own and inside archives, and changes nothing else", () => {
    const run = project(files);
    assert.match(ok(run.extract()), /4 programs to sign/);
    const check = JSON.parse(readFileSync(run.at("work/check.json"), "utf8"));
    assert.deepEqual(
      check.map(({ program }) => program),
      [
        `win: app-windows.tar.gz: ./app/${long}`,
        "win: app-windows.zip: app/App.EXE",
        "win: app-windows.zip: app/lib.dll",
        "win: setup.msi",
      ],
    );
    // The catalog's paths are relative to it, as the signing action reads them.
    assert.deepEqual(
      readFileSync(run.at("work/catalog.txt"), "utf8").trim().split("\n"),
      check.map(({ file }) => `./${file}`),
    );
    run.sign();
    ok(run.repack());
    for (const name of ["app-windows.zip", "app-windows.tar.gz"]) {
      const before = listing(run.at("unsigned/win", name));
      const after = listing(run.at("signed/win", name));
      assert.deepEqual(
        after,
        before.map((row) =>
          Array.isArray(row) && /\.(exe|dll)$/i.test(row[0])
            ? [...row.slice(0, 3), `${row[3]}\nSIGNED`]
            : row,
        ),
        name,
      );
    }
    for (const name of ["docs.zip", "notes.txt"]) {
      assert.deepEqual(
        readFileSync(run.at("signed/win", name)),
        readFileSync(run.at("unsigned/win", name)),
      );
    }
    const manifest = JSON.parse(readFileSync(run.at("signed.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest.win), [
      "app-windows.tar.gz",
      "app-windows.zip",
      "setup.msi",
    ]);
    assert.deepEqual(manifest.win["setup.msi"], {
      sha256: sha256("installer\nSIGNED"),
      files: [{ path: "setup.msi", sha256: sha256("installer\nSIGNED") }],
    });
    // The same signed programs give the same archives.
    ok(run.repack("again"));
    for (const name of readdirSync(run.at("signed/win"))) {
      assert.deepEqual(
        readFileSync(run.at("again/win", name)),
        readFileSync(run.at("signed/win", name)),
        name,
      );
    }
  });

  test("gives collect.sh files without the manifest, so SHA256SUMS lists signed files only", () => {
    const run = project(files);
    ok(run.extract());
    run.sign();
    ok(run.repack());
    mkdirSync(run.at("runner/builds"), { recursive: true });
    cpSync(run.at("signed/win"), run.at("runner/builds/win"), {
      recursive: true,
    });
    const collected = spawnSync("bash", [join(builds, "collect.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        BUILDS: "win",
        RUNNER_TEMP: run.at("runner"),
        STAGED: run.at("collected"),
      },
    });
    ok(collected);
    const sums = readFileSync(
      run.at("collected/github-release/SHA256SUMS"),
      "utf8",
    );
    assert.deepEqual(
      sums
        .trim()
        .split("\n")
        .map((line) => line.split("  ")[1]),
      Object.keys(files).sort(),
    );
    assert.ok(sums.includes(`${sha256("installer\nSIGNED")}  setup.msi`));
  });

  test("matches staged files with what was signed, and refuses any other", () => {
    const run = project(files);
    ok(run.extract());
    run.sign();
    ok(run.repack());
    assert.match(ok(run.match()), /hold the 4 programs the release signed/);
    refused(
      run.match({ staged: { "setup.msi": "installer" } }),
      /setup\.msi is not the file the build win signed/,
    );
    refused(
      run.match({ builds: '["win", "win-arm64"]' }),
      /lists the builds win, not win, win-arm64/,
    );

    const manifest = JSON.parse(readFileSync(run.at("signed.json"), "utf8"));
    const change = (edit) => {
      const copy = structuredClone(manifest);
      edit(copy);
      writeFileSync(run.at("signed.json"), JSON.stringify(copy));
    };
    change((copy) => {
      copy.win = {};
    });
    refused(run.match(), /lists no signed file for the build win/);
    change((copy) => {
      copy.win["app-windows.zip"].files.pop();
    });
    refused(run.match(), /does not hold the programs/);
    change((copy) => {
      copy.win["app-windows.zip"].files = [];
    });
    refused(run.match(), /does not hold the programs/);
    const missing = project(files);
    mkdirSync(missing.at("signed/win"), { recursive: true });
    refused(missing.match(), /no manifest of its signed programs/);
  });

  test("refuses builds it cannot sign whole", () => {
    for (const [name, contents, message] of [
      ["no program", { "notes.txt": "x" }, /wrote no program to sign/],
      [
        "an archive with no program",
        { "app.zip": [["a.txt", "x", 0o644]] },
        /wrote no program to sign/,
      ],
      [
        "an unsupported format",
        { "a.exe": "x", "app.7z": "x" },
        /app\.7z, a format the release cannot open or sign/,
      ],
      [
        "a bundle",
        { "a.exe": "x", "app.msixbundle": "x" },
        /app\.msixbundle, a format/,
      ],
      [
        "a link in a zip",
        { "app.zip": [["a.exe", "b.exe", "link"]] },
        /holds a link at 'a\.exe'/,
      ],
      [
        "a link in a tar",
        { "app.tgz": [["a.exe", "/etc/passwd", "link"]] },
        /holds a link or a special file/,
      ],
      [
        "a path out of the archive",
        { "app.zip": [["../a.exe", "x", 0o755]] },
        /leaves the archive/,
      ],
      [
        "an absolute path",
        { "app.tar.gz": [["/a.exe", "x", 0o755]] },
        /leaves the archive/,
      ],
      [
        "a drive",
        { "app.zip": [["C:/a.exe", "x", 0o755]] },
        /leaves the archive/,
      ],
      [
        "a path twice",
        {
          "app.zip": [
            ["a.exe", "x", 0o755],
            ["A.exe", "y", 0o755],
          ],
        },
        /more than once/,
      ],
      [
        "a broken archive",
        { "app.zip": "not a zip" },
        /Could not read app\.zip/,
      ],
      ["a broken tar", { "app.tgz": "not a tar" }, /Could not read app\.tgz/],
    ]) {
      const run = project(contents);
      refused(run.extract(), message);
      assert.ok(!existsSync(run.at("work/catalog.txt")), name);
    }
  });

  test("refuses a checksum the build wrote before signing", () => {
    for (const algorithm of ["sha256", "sha512"]) {
      const sum = createHash(algorithm).update("program").digest("hex");
      const run = project({
        "app.exe": "program",
        [`app.exe.${algorithm}`]: `${sum.toUpperCase()}  app.exe\n`,
      });
      ok(run.extract());
      run.sign();
      refused(run.repack(), /gives a checksum of app\.exe from before/);
    }
  });
});

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]);
describe("check-signatures.ps1", { skip: pwsh.status !== 0 }, () => {
  const script = join(
    rendered().target,
    ".github/actions/intentional-release/builds/check-signatures.ps1",
  );
  // Stands in for Windows, which alone reads signatures: a file's content says
  // what its signature is, and signtool refuses a file that says "refuse".
  const check = (programs, publisher = "") => {
    const folder = mkdtempSync(join(scratch, "check-"));
    const list = Object.entries(programs).map(([file, content]) => {
      writeFileSync(join(folder, file), content);
      return { file, program: `win: ${file}` };
    });
    writeFileSync(join(folder, "check.json"), JSON.stringify(list));
    const signtool = join(folder, "signtool.ps1");
    writeFileSync(
      signtool,
      'if ((Get-Content -Raw $args[2]) -match "refuse") { "SignTool Error"; exit 1 }; exit 0',
    );
    const harness = join(folder, "harness.ps1");
    writeFileSync(
      harness,
      `function Get-AuthenticodeSignature([string]$LiteralPath) {
  $words = (Get-Content -Raw $LiteralPath) -split " "
  $certificate = [pscustomobject]@{ Name = $words[1] }
  $certificate | Add-Member ScriptMethod GetNameInfo { param($type, $issuer) $this.Name }
  [pscustomobject]@{ Status = $words[0]; SignerCertificate = $certificate; TimeStamperCertificate = $(if ($words -contains "stamped") { "tsa" } else { $null }) }
}
. '${script}' -Folder '${folder}' -Publisher '${publisher}' -SignTool '${signtool}'
exit $LASTEXITCODE
`,
    );
    return spawnSync("pwsh", ["-NoProfile", "-File", harness], {
      encoding: "utf8",
    });
  };

  test("passes only trusted, timestamped signatures by the publisher", () => {
    const good = check({ "a.exe": "Valid Wyrd stamped" }, "Wyrd");
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /Signed: win: a\.exe/);
    for (const [content, publisher, message] of [
      ["NotSigned Wyrd stamped", "", /its signature is NotSigned/],
      ["HashMismatch Wyrd stamped", "", /its signature is HashMismatch/],
      ["Valid Wyrd", "", /it has no timestamp/],
      ["Valid Other stamped", "Wyrd", /its publisher is 'Other', not 'Wyrd'/],
      ["Valid wyrd stamped", "Wyrd", /its publisher is 'wyrd'/],
      ["Valid Wyrd stamped refuse", "", /signtool refuses it/],
    ]) {
      const bad = check(
        { "good.exe": "Valid Wyrd stamped", "bad.exe": content },
        publisher,
      );
      assert.equal(bad.status, 1, content);
      assert.match(bad.stdout, message);
      assert.match(bad.stdout, /::error::win: bad\.exe/);
    }
  });

  test("fails with nothing to check", () => {
    const empty = check({});
    assert.equal(empty.status, 1);
    assert.match(empty.stdout, /no signed program to check/);
  });
});
