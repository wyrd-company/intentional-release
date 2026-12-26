// Two composite actions for a release shaped like devcontainer-builder's.
// The Linux x64 fixture runs a native executable. The other files have the
// headers the pack-time checks read, so the fixture needs no cross-compiler.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scope = "@fixture-platform";
const systems = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const scratch = mkdtempSync(join(tmpdir(), "npm-platform-fixture-"));
const { BUILD, FILES_DIRECTORY, OUTPUT_DIRECTORY, VERSION } = process.env;

const tar = (args) => execFileSync("tar", args, { stdio: "inherit" });
function build() {
  const program = join(scratch, "program");
  if (BUILD === "linux-x64") {
    copyFileSync("/bin/bash", program);
  } else {
    const header = Buffer.alloc(64);
    if (BUILD === "linux-arm64") {
      header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
      header.writeUInt16LE(0xb7, 18);
    } else {
      header.writeUInt32LE(0xfeedfacf);
      header.writeUInt32LE(BUILD === "darwin-x64" ? 0x01000007 : 0x0100000c, 4);
    }
    writeFileSync(program, header, { mode: 0o755 });
  }
  mkdirSync(OUTPUT_DIRECTORY, { recursive: true });
  if (BUILD === "linux-arm64") {
    copyFileSync(program, join(OUTPUT_DIRECTORY, `${BUILD}-program`));
  } else {
    tar([
      "-czf",
      join(OUTPUT_DIRECTORY, `${BUILD}.tar.gz`),
      "-C",
      scratch,
      "program",
    ]);
  }
}

function pack() {
  const checksums = readFileSync(join(FILES_DIRECTORY, "SHA256SUMS"), "utf8");
  for (const name of ["launcher", ...systems]) {
    const pkg = join(scratch, name);
    mkdirSync(pkg);
    const [os, cpu] = name.split("-");
    const manifest = { name: `${scope}/${name}`, version: VERSION };
    if (name === "launcher") {
      manifest.bin = "cli.cjs";
      manifest.optionalDependencies = Object.fromEntries(
        systems.map((platform) => [`${scope}/${platform}`, VERSION]),
      );
      writeFileSync(
        join(pkg, "cli.cjs"),
        `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const pkg = require.resolve("${scope}/" + process.platform + "-" + process.arch + "/program");
const result = spawnSync(pkg, process.argv.slice(2), { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
        { mode: 0o755 },
      );
    } else {
      manifest.os = [os];
      manifest.cpu = [cpu];
      const file =
        name === "linux-arm64" ? `${name}-program` : `${name}.tar.gz`;
      if (!checksums.includes(`  ${file}\n`))
        throw new Error(`SHA256SUMS lacks ${file}`);
      const asset = join(FILES_DIRECTORY, file);
      if (name === "linux-arm64") copyFileSync(asset, join(pkg, "program"));
      else tar(["-xzf", asset, "-C", pkg]);
    }
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--pack-destination", OUTPUT_DIRECTORY],
      {
        cwd: pkg,
        stdio: "inherit",
      },
    );
  }
}

try {
  if (process.argv[2] === "build") build();
  else pack();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
