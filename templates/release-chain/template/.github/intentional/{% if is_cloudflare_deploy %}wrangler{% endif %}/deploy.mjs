import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";

const {
  TOOLS,
  ENVIRONMENT,
  TAG,
  D1,
  RUNNER_TEMP,
  GITHUB_OUTPUT,
  GITHUB_STEP_SUMMARY,
} = process.env;
if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID)
  throw new Error(
    `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for ${ENVIRONMENT}`,
  );
if (!TAG) throw new Error("Missing Worker release tag");
if (!RUNNER_TEMP) throw new Error("Missing RUNNER_TEMP");

const ENV_FILE = /^(?:\.env(?:\..+)?|\.dev\.vars(?:\..+)?)$/;
for (const entry of readdirSync(process.cwd(), {
  recursive: true,
  withFileTypes: true,
})) {
  if (ENV_FILE.test(entry.name))
    throw new Error(
      `Unexpected environment file ${entry.name} in Worker deployment directory`,
    );
}

const isolated = mkdtempSync(join(RUNNER_TEMP, "wrangler-env-"));
const wranglerEnv = {
  ...process.env,
  HOME: join(isolated, "home"),
  XDG_CONFIG_HOME: join(isolated, "xdg"),
  WRANGLER_LOG_PATH: join(isolated, "logs"),
};
for (const dir of [
  wranglerEnv.HOME,
  wranglerEnv.XDG_CONFIG_HOME,
  wranglerEnv.WRANGLER_LOG_PATH,
])
  mkdirSync(dir, { recursive: true });

const config = "wrangler.json";
function wrangler(args, initial = false) {
  const result = spawnSync(
    join(TOOLS, "node_modules/.bin/wrangler"),
    [...args, "--config", config, "--env", ENVIRONMENT],
    { encoding: "utf8", env: wranglerEnv },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr + result.stdout;
    if (
      initial &&
      (/\[code: 10007\]/.test(detail) ||
        /The Worker [\w-]+ has no deployments\./.test(detail))
    )
      return;
    throw new Error(`Wrangler ${args[0]} failed: ${detail}`);
  }
  if (args.includes("--json")) return JSON.parse(result.stdout);
  console.log(result.stdout);
}

function active(initial) {
  const deployment = wrangler(["deployments", "status", "--json"], initial);
  if (deployment === undefined) return;
  const versions = deployment?.versions;
  const id = versions?.[0]?.version_id;
  if (
    !Array.isArray(versions) ||
    versions.length !== 1 ||
    versions[0].percentage !== 100 ||
    typeof id !== "string" ||
    !id.trim()
  )
    throw new Error("Expected one active version serving 100% of traffic");
  const version = wrangler(["versions", "view", id, "--json"]);
  const annotations = version?.annotations;
  const tag = annotations?.["workers/tag"];
  if (
    version?.id !== id ||
    (annotations !== undefined &&
      (!annotations ||
        typeof annotations !== "object" ||
        Array.isArray(annotations))) ||
    (tag !== undefined && typeof tag !== "string")
  )
    throw new Error(`Invalid response for version ${id}`);
  const message = `${ENVIRONMENT} expected ${TAG}, active version ${id} serves ${tag ?? "(untagged)"}`;
  appendFileSync(GITHUB_STEP_SUMMARY, `${message}\n\n`);
  console.log(message);
  return { id, tag };
}

let current = active(true);
if (current?.tag !== TAG) {
  for (const binding of D1.split(" ").filter(Boolean))
    wrangler(["d1", "migrations", "apply", binding, "--remote"]);
  // A static site has no script, so it has no entry to name.
  const entry = existsSync("entry.txt")
    ? [readFileSync("entry.txt", "utf8")]
    : [];
  wrangler(["deploy", ...entry, "--no-bundle", "--tag", TAG]);
  current = active(false);
  if (current.tag !== TAG)
    throw new Error(
      `${ENVIRONMENT} version ${current.id} serves ${current.tag}, expected ${TAG}`,
    );
}
appendFileSync(GITHUB_OUTPUT, `version-id=${current.id}\n`);
