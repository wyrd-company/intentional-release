import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const { TOOLS, ENVIRONMENT, TAG, D1, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } =
  process.env;
if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID)
  throw new Error(
    `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for ${ENVIRONMENT}`,
  );
if (!TAG) throw new Error("Missing Worker release tag");
const config = "wrangler.json";
function wrangler(args, initial = false) {
  const result = spawnSync(
    join(TOOLS, "node_modules/.bin/wrangler"),
    [...args, "--config", config, "--env", ENVIRONMENT],
    { encoding: "utf8" },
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
