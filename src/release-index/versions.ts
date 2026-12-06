// The order of a release unit's versions: Semantic Versioning 2.0.0
// precedence (https://semver.org/spec/v2.0.0.html#spec-item-11). The message
// specification makes every version one, with no `v` prefix.

const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const numericIdentifier = /^(?:0|[1-9]\d*)$/;

const parse = (version: string) => {
  const match = versionPattern.exec(version);
  if (!match)
    throw new Error(`${version} is not a Semantic Versioning 2.0.0 version`);
  return {
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  };
};

const compareNumbers = (a: bigint, b: bigint): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * Numeric identifiers compare as numbers, and before alphanumeric ones, which
 * compare in ASCII order.
 */
const compareIdentifiers = (a: string, b: string): number => {
  const aNumeric = numericIdentifier.test(a);
  const bNumeric = numericIdentifier.test(b);
  if (aNumeric && bNumeric) return compareNumbers(BigInt(a), BigInt(b));
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/**
 * Negative when `a` comes before `b`, positive when it comes after, and zero
 * when both have the same precedence. A prerelease comes before its release,
 * and build metadata does not count.
 */
export const compareVersions = (a: string, b: string): number => {
  const x = parse(a);
  const y = parse(b);
  for (let part = 0; part < 3; part += 1) {
    const order = compareNumbers(x.core[part], y.core[part]);
    if (order !== 0) return order;
  }
  if (x.prerelease.length === 0 || y.prerelease.length === 0)
    return Math.sign(y.prerelease.length - x.prerelease.length);
  const shared = Math.min(x.prerelease.length, y.prerelease.length);
  for (let field = 0; field < shared; field += 1) {
    const order = compareIdentifiers(x.prerelease[field], y.prerelease[field]);
    if (order !== 0) return order;
  }
  return Math.sign(x.prerelease.length - y.prerelease.length);
};

/** Whether `a` is a newer version than `b`. */
export const isNewer = (a: string, b: string): boolean =>
  compareVersions(a, b) > 0;
