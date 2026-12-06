// Select older anchors by the unit and version in a verified tag record.
// stdin contains the SHA and ref of each remote anchor as read by Git.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [unit, version, prefix, own] = process.argv.slice(2);
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*))*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;
const current = semver.exec(version);
if (!current || current[4]) {
  throw new Error(
    "The published Action version must be a stable SemVer version.",
  );
}

const olderThanCurrent = (recordedVersion) => {
  const earlier = semver.exec(recordedVersion);
  if (!earlier) return false;
  for (const field of [1, 2, 3]) {
    const left = BigInt(earlier[field]);
    const right = BigInt(current[field]);
    if (left !== right) return left < right;
  }
  // At the same major, minor and patch, a prerelease precedes the stable
  // version. Build metadata never affects precedence.
  return earlier[4] !== undefined;
};

const releaseOf = (tag, sha) => {
  const verification = spawnSync(
    "intentional",
    ["verify", "--json", "--", tag],
    {
      encoding: "utf8",
    },
  );
  if (verification.status !== 0) return [];
  const result = JSON.parse(verification.stdout);
  return result.verified && !result.baseline && result.target === sha
    ? result.identity_tags
    : [];
};

const isOlderUnitTag = (tag) => {
  const record = spawnSync("git", ["cat-file", "tag", `refs/tags/${tag}`], {
    encoding: "utf8",
  });
  if (record.status !== 0) return false;
  const tagId = /^tag-id: (.+)$/m.exec(record.stdout)?.[1];
  const version = /^version: (.+)$/m.exec(record.stdout)?.[1];
  return tagId === `release-unit/${unit}/primary` && olderThanCurrent(version);
};

for (const line of readFileSync(0, "utf8").trim().split("\n")) {
  if (!line) continue;
  const [sha, ref] = line.split("\t");
  if (
    ref === own ||
    (ref.startsWith(prefix) &&
      releaseOf(ref.slice(prefix.length), sha).some(isOlderUnitTag))
  ) {
    console.log(line);
  }
}
