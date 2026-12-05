import { readFileSync } from "node:fs";

const [subject] = readFileSync(process.argv[2], "utf8").split(/\r?\n/, 1);
if (!/^[a-z][a-z0-9-]*(?:\([^()]+\))?!?: \S/i.test(subject)) {
  console.error(
    "Use a Conventional Commit subject such as 'fix(scope): describe the change'",
  );
  process.exitCode = 1;
}
