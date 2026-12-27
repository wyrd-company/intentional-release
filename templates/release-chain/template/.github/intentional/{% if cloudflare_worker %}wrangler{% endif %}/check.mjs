import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";

const { ENVIRONMENT, STAGED, RUNNER_TEMP, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } =
  process.env;
const name = `cloudflare-worker-${ENVIRONMENT}.tar.gz`;
const path = join(RUNNER_TEMP, name);
const files = JSON.parse(STAGED).targets["cloudflare-worker"]?.files.filter(
  (file) => file.name === name,
);
const expected = files?.length === 1 ? files[0].sha256 : undefined;
const actual = existsSync(path)
  ? createHash("sha256").update(readFileSync(path)).digest("hex")
  : undefined;
if (!actual || expected !== actual) {
  const message = `${name} SHA-256 expected ${expected ?? "missing"}, received ${actual ?? "missing"}`;
  appendFileSync(GITHUB_STEP_SUMMARY, `${message}\n`);
  throw new Error(message);
}

const ENV_FILE = /^(?:\.env(?:\..+)?|\.dev\.vars(?:\..+)?)$/;

if (process.argv[2] === "extract") {
  const directory = mkdtempSync(join(RUNNER_TEMP, "worker-deploy-"));
  // GNU tar refuses parent traversals. Reject links, special files, and
  // environment files before extraction.
  const listing = execFileSync("tar", ["-tvzf", path], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (/^[^d-]/m.test(listing.trimEnd()))
    throw new Error("Unexpected Worker archive member");
  const members = execFileSync("tar", ["-tzf", path], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .filter(Boolean);
  for (const member of members) {
    const base = member.replace(/\/+$/, "").split("/").at(-1) ?? "";
    if (ENV_FILE.test(base))
      throw new Error(
        `Unexpected environment file ${member} in Worker archive`,
      );
  }
  execFileSync("tar", [
    "-xzf",
    path,
    "-C",
    directory,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
  for (const entry of readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (ENV_FILE.test(entry.name))
      throw new Error(
        `Unexpected environment file ${entry.name} in Worker deployment directory`,
      );
  }
  const read = (file) => readFileSync(join(directory, file), "utf8");
  const config = JSON.parse(read("wrangler.json"), (key, value) => {
    if (key === "build")
      throw new Error("Worker deployment config contains a build key");
    return value;
  });
  const env = config?.env?.[ENVIRONMENT];
  const main = env?.main ?? config?.main;
  // build.mjs leaves main and the entry out of a static site.
  const entry =
    main || existsSync(join(directory, "entry.txt"))
      ? read("entry.txt")
      : undefined;
  if (
    !env?.name ||
    main !== entry ||
    (entry === undefined
      ? (env.assets ?? config.assets)?.directory !== "assets"
      : !/^bundle\/[^\r\n]+$/.test(entry) ||
        entry.split("/").includes("..") ||
        !lstatSync(join(directory, entry)).isFile())
  )
    throw new Error("Invalid Worker deployment configuration or entry");
  appendFileSync(GITHUB_OUTPUT, `directory=${directory}\n`);
}
