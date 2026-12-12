// Compare two SemVer versions by precedence, as semver.org defines it.
// Usage: node semver-compare.mjs <left> <right>
// Prints -1 when left precedes right, 1 when it follows, and 0 when they
// have the same precedence; build metadata never counts. A version that is
// not SemVer exits with status 2.
const pattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*))*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

const parse = (text) => {
  const match = pattern.exec(text ?? "");
  if (!match) {
    console.error(`${text} is not a SemVer version.`);
    process.exit(2);
  }
  return {
    numbers: [match[1], match[2], match[3]].map(BigInt),
    prerelease: match[4]?.split("."),
  };
};

const order = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// Numeric identifiers compare as numbers and precede alphanumeric ones, which
// compare as ASCII text. A longer list wins when the shared part is equal.
const identifiers = (left, right) => {
  for (let at = 0; at < Math.min(left.length, right.length); at++) {
    const [a, b] = [left[at], right[at]];
    const [numericA, numericB] = [/^\d+$/.test(a), /^\d+$/.test(b)];
    const result =
      numericA && numericB
        ? order(BigInt(a), BigInt(b))
        : numericA
          ? -1
          : numericB
            ? 1
            : order(a, b);
    if (result !== 0) return result;
  }
  return order(left.length, right.length);
};

const compare = (left, right) => {
  for (let at = 0; at < 3; at++) {
    const result = order(left.numbers[at], right.numbers[at]);
    if (result !== 0) return result;
  }
  // A version with a prerelease precedes the same version without one.
  if (!left.prerelease || !right.prerelease) {
    return order(!left.prerelease, !right.prerelease);
  }
  return identifiers(left.prerelease, right.prerelease);
};

const [left, right] = process.argv.slice(2);
console.log(compare(parse(left), parse(right)));
