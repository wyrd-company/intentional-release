import { execFileSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse as jsonc } from "jsonc-parser";
import { parse as toml } from "smol-toml";

const { CONFIG, DESTINATIONS, ENVIRONMENT, D1, RUNNER_TEMP } = process.env;
const root = dirname(CONFIG);
const bindings = D1.split(" ").filter(Boolean);
const read = (file) => readFileSync(file, "utf8");

function configuration() {
  const source = read(CONFIG);
  const errors = [];
  const config = CONFIG.endsWith(".toml")
    ? toml(source)
    : jsonc(source, errors, { allowTrailingComma: true });
  if (errors.length)
    throw new Error(`Invalid ${CONFIG} at offset ${errors[0].offset}`);
  const names = new Set();
  for (const destination of DESTINATIONS.split(" ")) {
    const env = config.env?.[destination];
    if (
      typeof env?.name !== "string" ||
      !env.name.trim() ||
      names.has(env.name)
    )
      throw new Error(`Set a distinct Worker name in env.${destination}`);
    names.add(env.name);
    for (const binding of bindings) {
      const db = env.d1_databases?.find((item) => item.binding === binding);
      if (
        typeof db?.database_id !== "string" ||
        !db.database_id.trim() ||
        (db.migrations_dir !== undefined &&
          (typeof db.migrations_dir !== "string" || !db.migrations_dir.trim()))
      )
        throw new Error(
          `Configure D1 binding ${binding} with database_id and migrations_dir in env.${destination}`,
        );
    }
  }
  return config;
}

function workerEntry(archive, meta) {
  const entries = Object.entries(JSON.parse(read(meta)).outputs).filter(
    ([, output]) => output.entryPoint,
  );
  if (entries.length !== 1 || !entries[0][1].exports.length)
    throw new Error(
      "Expected one module Worker entry in the Wrangler metafile",
    );
  // Wrangler reports output paths relative to the config directory.
  const entry = relative(archive, resolve(root, entries[0][0]));
  if (!entry.startsWith("bundle/") || !lstatSync(join(archive, entry)).isFile())
    throw new Error(`Invalid Worker entry ${entry}`);
  return entry;
}

function bundle(config) {
  const work = join(RUNNER_TEMP, "worker");
  const archive = join(work, "archive");
  const meta = join(work, "meta.json");
  const env = config.env[ENVIRONMENT];
  const assets = env.assets ?? config.assets;
  // A static site has files and no script of its own.
  const isStatic = !(env.main ?? config.main) && !!assets?.directory;
  mkdirSync(archive, { recursive: true });
  execFileSync(
    join(import.meta.dirname, "node_modules/.bin/wrangler"),
    [
      "deploy",
      "--config",
      CONFIG,
      "--env",
      ENVIRONMENT,
      "--dry-run",
      "--outdir",
      join(archive, "bundle"),
      "--metafile",
      meta,
    ],
    { stdio: "inherit" },
  );
  if (isStatic) {
    // Wrangler bundles a placeholder script here. Deployed as the entry, it
    // would answer missing pages in place of the site's not_found_handling.
    rmSync(join(archive, "bundle"), { recursive: true });
  } else {
    const entry = workerEntry(archive, meta);
    writeFileSync(join(archive, "entry.txt"), entry);
    for (const section of [config, env]) {
      section.main = entry;
      section.find_additional_modules = true;
    }
  }
  if (assets?.directory) {
    cpSync(resolve(root, assets.directory), join(archive, "assets"), {
      recursive: true,
    });
    assets.directory = "assets";
  }
  for (const binding of bindings) {
    const db = env.d1_databases.find((item) => item.binding === binding);
    const source = resolve(root, db.migrations_dir ?? "migrations");
    db.migrations_dir = `migrations/${binding}`;
    if (!lstatSync(source).isDirectory())
      throw new Error(`Expected a migration directory for ${binding}`);
    cpSync(source, join(archive, db.migrations_dir), { recursive: true });
  }
  for (const section of [config, ...Object.values(config.env)]) {
    delete section.build;
    delete section.account_id;
  }
  writeFileSync(join(archive, "wrangler.json"), JSON.stringify(config));
  for (const file of readdirSync(archive, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isDirectory() && !file.isFile())
      throw new Error(`Unexpected non-regular Worker input ${file.name}`);
    if (/^(?:\.env(?:\..+)?|\.dev\.vars(?:\..+)?)$/.test(file.name))
      throw new Error(
        `Unexpected environment file ${file.name} in Worker bundle`,
      );
  }
  execFileSync("tar", [
    "-czf",
    join(RUNNER_TEMP, `cloudflare-worker-${ENVIRONMENT}.tar.gz`),
    "-C",
    archive,
    ".",
  ]);
}

// Validate the tagged configuration before running the optional preparation action.
const config = configuration();
if (process.argv[2] === "bundle") bundle(config);
