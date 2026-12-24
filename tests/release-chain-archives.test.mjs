import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  applied,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
  template,
} from "./fixtures/release-chain/render.mjs";

// The chain extracts each build's archive itself, with a tool the runner's
// operating system provides, before the smoke action tests it.

const answers = { release_model: intentionalModel, ...intentionalAnswers };
const extractScript = join(
  template,
  "template/.github/actions/intentional-release/builds/extract.sh",
);

const workflow = (rendered, name) => {
  const parsed = spawnSync(
    "yq",
    ["--output-format=json", ".", `.github/workflows/${name}.yml`],
    { cwd: rendered.target, encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
};

const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: "utf8", ...options });

// A folder holding app/app, packed as each format the chain extracts.
const packed = () => {
  const root = mkdtempSync(join(scratch, "extract-"));
  const source = join(root, "source");
  mkdirSync(join(source, "app"), { recursive: true });
  writeFileSync(join(source, "app", "app"), "#!/bin/sh\necho app\n", {
    mode: 0o755,
  });
  assert.equal(
    run("tar", ["-czf", join(root, "app.tar.gz"), "app"], { cwd: source })
      .status,
    0,
  );
  assert.equal(
    run("tar", ["-czf", join(root, "app.tgz"), "app"], { cwd: source }).status,
    0,
  );
  const zip = run("python3", [
    "-I",
    "-c",
    "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n    z.write(sys.argv[2], 'app/app')",
    join(root, "app.zip"),
    join(source, "app", "app"),
  ]);
  assert.equal(zip.status, 0, zip.stderr);
  return root;
};

const extract = (archive, destination, env = {}) =>
  run("bash", [extractScript, archive, destination], {
    env: { ...process.env, RUNNER_OS: "Linux", ...env },
  });

describe("the chain's archive extraction", () => {
  test("extracts a .tar.gz, a .tgz and a .zip on Linux into a new folder", () => {
    const root = packed();
    for (const name of ["app.tar.gz", "app.tgz", "app.zip"]) {
      const destination = join(root, `out-${name}`);
      const result = extract(join(root, name), destination);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(
        readFileSync(join(destination, "app", "app"), "utf8"),
        "#!/bin/sh\necho app\n",
        name,
      );
    }
  });

  test("refuses an archive the build did not write, and lists what it did", () => {
    const root = packed();
    const result = extract(join(root, "missing.zip"), join(root, "out"));
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /::error::The archive missing\.zip is not among the build's files\./,
    );
    assert.match(result.stdout, /^app\.tar\.gz$/m);
    assert.equal(existsSync(join(root, "out")), false);
  });

  test("refuses a format it does not extract, and an existing destination", () => {
    const root = packed();
    writeFileSync(join(root, "app.7z"), "");
    const format = extract(join(root, "app.7z"), join(root, "out"));
    assert.equal(format.status, 1);
    assert.match(format.stdout, /app\.7z is not a \.zip, \.tar\.gz or \.tgz/);
    mkdirSync(join(root, "taken"));
    const taken = extract(join(root, "app.tar.gz"), join(root, "taken"));
    assert.equal(taken.status, 1);
    assert.match(taken.stdout, /already exists/);
  });

  test("on Linux, names the tools a .zip needs when the runner has none", () => {
    const root = packed();
    const bin = join(root, "bin");
    mkdirSync(bin);
    // Only what the script needs besides a zip tool.
    for (const tool of ["bash", "dirname", "mkdir", "ls", "find", "sort"]) {
      const path = run("bash", ["-c", `command -v ${tool}`]).stdout.trim();
      writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${path} "$@"\n`, {
        mode: 0o755,
      });
    }
    const result = run(
      join(bin, "bash"),
      [extractScript, join(root, "app.zip"), join(root, "out")],
      { env: { PATH: bin, RUNNER_OS: "Linux" } },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      /::error::No tool on this runner extracts app\.zip: install unzip or bsdtar/,
    );
  });

  test("on Windows, extracts with the system's own tar.exe, never unzip", () => {
    const root = packed();
    const systemRoot = join(root, "Windows");
    mkdirSync(join(systemRoot, "System32"), { recursive: true });
    const calls = join(root, "calls");
    const tarPath = run("bash", ["-c", "command -v tar"]).stdout.trim();
    const bsdtar = run("bash", ["-c", "command -v bsdtar"]).stdout.trim();
    // Stands in for Windows' bsdtar, which reads a .zip and a .tar.gz alike.
    writeFileSync(
      join(systemRoot, "System32", "tar.exe"),
      `#!/bin/bash\necho "tar.exe $*" >>${JSON.stringify(calls)}\ncase "$2" in\n  *.zip) ${bsdtar ? `exec ${bsdtar} "$@"` : 'cd "$4" && exec python3 -I -m zipfile -e "$2" .'} ;;\n  *) exec ${tarPath} "$@" ;;\nesac\n`,
    );
    chmodSync(join(systemRoot, "System32", "tar.exe"), 0o755);
    const bin = join(root, "bin");
    mkdirSync(bin);
    // cygpath converts nothing here: the paths are already POSIX paths.
    writeFileSync(join(bin, "cygpath"), '#!/bin/sh\necho "$2"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "unzip"),
      `#!/bin/sh\necho "unzip $*" >>${JSON.stringify(calls)}\nexit 127\n`,
      { mode: 0o755 },
    );
    for (const name of ["app.zip", "app.tar.gz"]) {
      const destination = join(root, `out-${name}`);
      const result = extract(join(root, name), destination, {
        RUNNER_OS: "Windows",
        SYSTEMROOT: systemRoot,
        PATH: `${bin}:${process.env.PATH}`,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.ok(existsSync(join(destination, "app", "app")), name);
    }
    const log = readFileSync(calls, "utf8");
    assert.match(log, /^tar\.exe -xf \S+app\.zip -C \S+out-app\.zip$/m);
    assert.match(log, /^tar\.exe -xf \S+app\.tar\.gz -C \S+out-app\.tar\.gz$/m);
    assert.doesNotMatch(log, /unzip/);
  });
});

// The import table lives in the second section and lists KERNEL32 before
// the DLL under test. These files are data for the reader and are never run.
function windowsExecutable(dll, { delay = false, pe32 = false } = {}) {
  const image = Buffer.alloc(0x600);
  const optional = 0x98;
  const directories = optional + (pe32 ? 96 : 112);
  const section = directories + 16 * 8;
  image.write("MZ", 0);
  image.writeUInt32LE(0x80, 0x3c);
  image.write("PE", 0x80);
  image.writeUInt16LE(2, 0x86); // two sections
  image.writeUInt16LE(section - optional, 0x94);
  image.writeUInt16LE(pe32 ? 0x10b : 0x20b, optional);
  image.writeUInt32LE(0x200, optional + 60); // size of headers
  image.writeUInt32LE(16, directories - 4);
  for (const [index, rva, rawOffset] of [
    [0, 0x1000, 0x200],
    [1, 0x2000, 0x400],
  ]) {
    const header = section + index * 40;
    image.writeUInt32LE(rva, header + 12);
    image.writeUInt32LE(0x200, header + 16); // raw data size
    image.writeUInt32LE(rawOffset, header + 20);
  }
  if (dll) {
    const directory = directories + (delay ? 13 : 1) * 8;
    const stride = delay ? 32 : 20;
    image.writeUInt32LE(0x2000, directory);
    image.writeUInt32LE(3 * stride, directory + 4); // two DLLs and a terminator
    for (const [index, name] of ["KERNEL32.dll", dll].entries()) {
      const entry = 0x400 + index * stride;
      const nameOffset = 0x80 + index * 0x20;
      if (delay) image.writeUInt32LE(1, entry); // delay descriptor uses RVAs
      image.writeUInt32LE(0x2000 + nameOffset, entry + (delay ? 4 : 12));
      image.write(name, 0x400 + nameOffset);
    }
  }
  return image;
}

test("the rendered action refuses C++ imports and allows Windows system DLLs or no imports", () => {
  const rendered = applied(answers);
  const action = join(
    rendered.target,
    ".github/actions/intentional-release/windows-imports",
  );
  const archive = mkdtempSync(join(scratch, "windows-imports-"));
  const nested = join(archive, "nested folder");
  mkdirSync(nested);
  const check = () =>
    run(process.execPath, [join(action, "index.mjs")], {
      env: { ...process.env, "INPUT_ARCHIVE-DIRECTORY": archive },
    });

  writeFileSync(join(archive, "README.txt"), "VCRUNTIME140.dll");
  for (const dll of ["msvcrt.dll", "MFC42u.dll", "msvcp110_win.dll"]) {
    writeFileSync(join(archive, `${dll}.exe`), windowsExecutable(dll));
  }
  writeFileSync(join(archive, "no-imports.exe"), windowsExecutable());
  const good = check();
  assert.equal(good.status, 0, good.stderr);

  const unreadable = join(archive, "unreadable.exe");
  writeFileSync(unreadable, "");
  const unparsed = check();
  assert.equal(unparsed.status, 1, unparsed.stderr);
  assert.match(
    unparsed.stderr,
    /Cannot inspect Windows imports in .*unreadable\.exe/,
  );
  unlinkSync(unreadable);

  writeFileSync(
    join(nested, "app.EXE"),
    windowsExecutable("VCRUNTIME140_1.dll"),
  );
  writeFileSync(
    join(archive, "delayed.exe"),
    windowsExecutable("MSVCP140.dll", { delay: true, pe32: true }),
  );
  const redistributableDlls = [
    "concrt140.dll",
    "vccorlib140.dll",
    "vcomp140.dll",
    "vcamp140.dll",
    "mfc140u.dll",
    "mfcm140.dll",
  ];
  for (const dll of redistributableDlls) {
    writeFileSync(join(archive, `${dll}.exe`), windowsExecutable(dll));
  }
  const refused = check();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /app\.EXE imports VCRUNTIME140_1\.dll/);
  assert.match(refused.stderr, /delayed\.exe imports MSVCP140\.dll/);
  for (const dll of redistributableDlls) {
    assert.ok(
      refused.stderr.includes(`${dll}.exe imports ${dll}`),
      `Expected a refusal naming ${dll}.\n${refused.stderr}`,
    );
  }
});

describe("the archives in the interview", () => {
  test("smoke.yml extracts each named archive and passes its folder to the smoke action", () => {
    const rendered = applied({
      ...answers,
      github_release_archives: [
        "x86_64-unknown-linux-gnu app-{version}-linux.tar.gz",
        "x86_64-pc-windows-msvc app-windows.zip",
      ],
    });
    const { binaries, action } = workflow(rendered, "smoke").jobs;
    assert.deepEqual(
      binaries.strategy.matrix.include.map(({ target, archive }) => [
        target,
        archive,
      ]),
      [
        ["x86_64-unknown-linux-gnu", "app-{version}-linux.tar.gz"],
        ["aarch64-unknown-linux-gnu", ""],
        ["aarch64-apple-darwin", ""],
        ["x86_64-pc-windows-msvc", "app-windows.zip"],
      ],
    );
    const step = binaries.steps.find(
      ({ name }) => name === "Extract the build's archive",
    );
    assert.equal(step.if, "matrix.archive != ''");
    assert.equal(step.shell, "bash");
    assert.equal(step.env.VERSION, `\${{ needs.download.outputs.version }}`);
    const recipe = binaries.steps.at(-1);
    assert.equal(recipe.uses, answers.github_release_smoke_recipe);
    assert.equal(
      recipe.with["archive-directory"],
      `\${{ matrix.archive != '' && format('{0}/archive', runner.temp) || '' }}`,
    );
    assert.deepEqual(binaries.steps.at(-2), {
      name: "Check Windows runtime imports",
      if: "matrix.archive != ''",
      uses: "./.github/actions/intentional-release/windows-imports",
      with: { "archive-directory": `\${{ runner.temp }}/archive` },
    });
    assert.equal(binaries.steps.at(-3), step);

    // The step's command, with the version put into the archive's name.
    const temp = mkdtempSync(join(scratch, "extract-step-"));
    const staged = join(temp, "staged", "github-release");
    mkdirSync(join(temp, "source", "app"), { recursive: true });
    writeFileSync(join(temp, "source", "app", "app"), "app");
    mkdirSync(staged, { recursive: true });
    assert.equal(
      run("tar", ["-czf", join(staged, "app-1.2.3-linux.tar.gz"), "app"], {
        cwd: join(temp, "source"),
      }).status,
      0,
    );
    const result = run("bash", ["-c", step.run], {
      cwd: rendered.target,
      env: {
        ...process.env,
        ARCHIVE: "app-{version}-linux.tar.gz",
        VERSION: "1.2.3",
        RUNNER_OS: "Linux",
        RUNNER_TEMP: temp,
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      readFileSync(join(temp, "archive", "app", "app"), "utf8"),
      "app",
    );

    // The tagged Action's smoke test installs the build of its runner.
    const install = action.steps.find(
      ({ name }) => name === "Install the staged build on PATH",
    );
    assert.equal(install.with.target, "x86_64-unknown-linux-gnu");
    assert.equal(
      install.with["archive-directory"],
      `\${{ runner.temp }}/archive`,
    );
    const actionExtract = action.steps.find(
      ({ name }) => name === "Extract the build's archive",
    );
    assert.equal(
      actionExtract.env.ARCHIVE,
      `\${{ 'app-{version}-linux.tar.gz' }}`,
    );
  });

  test("with no archive named, the smoke action keeps the inputs it had", () => {
    const rendered = applied({ ...answers, github_release_archives: [] });
    assert.equal(
      existsSync(
        join(
          rendered.target,
          ".github/actions/intentional-release/windows-imports",
        ),
      ),
      false,
    );
    for (const name of ["smoke", "rehearse"]) {
      assert.equal(
        JSON.stringify(workflow(rendered, name)).includes("windows-imports"),
        false,
      );
    }
    const { binaries, action } = workflow(rendered, "smoke").jobs;
    for (const job of [binaries, action]) {
      assert.equal(
        job.steps.some(({ name }) => name === "Extract the build's archive"),
        false,
      );
    }
    const install = action.steps.find(
      ({ name }) => name === "Install the staged build on PATH",
    );
    for (const step of [binaries.steps.at(-1), install]) {
      assert.deepEqual(Object.keys(step.with).sort(), [
        "files-directory",
        "target",
        "version",
      ]);
    }
    assert.equal(
      binaries.strategy.matrix.include.some((build) => "archive" in build),
      false,
    );
    assert.equal(
      setupList(rendered.result).some((item) =>
        item.includes("archive-directory"),
      ),
      false,
    );
  });

  test("stops on an archive for a build the GitHub Release does not have, or a second archive for one build", () => {
    for (const archives of [
      ["freebsd app.tar.gz"],
      ["x86_64-pc-windows-msvc a.zip", "x86_64-pc-windows-msvc b.zip"],
    ]) {
      const stopped = render({ ...answers, github_release_archives: archives });
      assert.equal(stopped.result.kind, "stop", JSON.stringify(archives));
      assert.match(
        stopped.result.label,
        /An archive is named for a build the GitHub Release does not have, or a build is given two archives\./,
      );
    }
  });

  test("refuses an archive name it cannot extract or substitute", () => {
    for (const line of [
      "x86_64-pc-windows-msvc app.7z",
      "x86_64-pc-windows-msvc ../app.zip",
      "x86_64-pc-windows-msvc app-{target}.zip",
      "x86_64-pc-windows-msvc app$(id).zip",
      "x86_64-pc-windows-msvc",
    ]) {
      const refused = render({ ...answers, github_release_archives: [line] });
      assert.notEqual(refused.result.status, "applied", line);
      assert.ok(refused.result.errors?.github_release_archives, line);
    }
  });
});
