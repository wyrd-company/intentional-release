import { readFileSync } from "node:fs";

const allowed = new Set([
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT OR Apache-2.0",
]);

const licenses = JSON.parse(readFileSync(0, "utf8"));
for (const [license, packages] of Object.entries(licenses)) {
  if (allowed.has(license)) {
    continue;
  }
  for (const { name } of packages) {
    // Wrangler installs libvips as an optional local development binary.
    if (
      license === "LGPL-3.0-or-later" &&
      name.startsWith("@img/sharp-libvips-")
    ) {
      continue;
    }
    console.error(`Review the ${license} license for ${name}`);
    process.exitCode = 1;
  }
}
