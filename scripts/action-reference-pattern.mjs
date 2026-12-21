// Builds the pattern the release chain template's build and formula action
// answers must match. Toha checks answers with Rust's regex crate, which has
// no look-around, so each git rule a ref must follow is built into the
// pattern's structure. Run it to print the pattern, or with branch to print
// the branch name pattern; the template's tests
// check that templates/release-chain/template.yml holds what it prints.
//
// An action is local, ./ or ./<path>, or in another repository,
// <owner>/<repository>[/<path>]@<ref>. The ref follows git's ref name rules,
// as `git check-ref-format --allow-onelevel` applies them: components
// separated by single slashes, none beginning with a dot or ending with
// .lock; no .., no @{, no ASCII control character, space, ~ ^ : ? * [ or \;
// not ending with a slash or a dot; and not @ alone.
//
// Every character of an answer must also be one YAML carries literally in
// a double-quoted scalar, as release.yml writes it: in YAML 1.2's printable
// set, so not a C0 or C1 control character, DEL, U+FFFE or U+FFFF, and not
// U+0085, U+2028 or U+2029, which YAML 1.1 readers take as line breaks.
// Surrogates cannot reach the pattern: JSON and YAML answers cannot hold a
// lone one, and Toha refuses the answers document. The pattern writes code
// points as \x{...}, as Rust's regex crate reads them; with the u flag,
// JavaScript reads them as \u{...}, which forJavaScript() gives.

import { pathToFileURL } from "node:url";

// Characters no ref holds: Git's, then the ones YAML cannot carry.
const forbidden = String.raw`\x00-\x20\x7f-\x9f\x{2028}\x{2029}\x{fffe}\x{ffff}~^:?*\[\\`;

// A ref character other than / . @ and {, and other than the ones given.
const ordinary = (...also) => `[^${forbidden}/.@{${also.join("")}]`;
const o = ordinary();

// A word is a run of ref characters with no dot and no @{. The rest of a
// word, after a character other than @:
const wordRest = String.raw`(?:\{|${o}|@+${o})*@*`;
// A nonempty word, and a nonempty word other than @:
const word = String.raw`(?:(?:\{|${o}|@+${o})+@*|@+)`;
const wordNotAt = String.raw`(?:(?:\{|${o}|@+${o})+@*|@@+)`;
// The nonempty rest of a word, after a character other than @, whose first
// character is not the one given.
const restNotStarting = (character) =>
  String.raw`(?:(?:\{|${ordinary(character)}|@+${o})${wordRest}|@+)`;
// A nonempty word other than lock, which may not follow a component's dot
// at its end.
const wordNotLock = [
  restNotStarting("l"),
  `l${restNotStarting("o")}?`,
  `lo${restNotStarting("c")}?`,
  `loc${restNotStarting("k")}?`,
  `lock${word}`,
].join("|");

// A component: words joined by single dots, with no dot at its start and
// not ending with .lock. The last component does not end with a dot either.
const component = String.raw`${word}(?:(?:\.${word})*\.(?:${wordNotLock})?)?`;
const lastComponent = String.raw`${word}(?:(?:\.${word})*\.(?:${wordNotLock}))?`;
const lastComponentNotAt = String.raw`(?:${wordNotAt}(?:(?:\.${word})*\.(?:${wordNotLock}))?|@(?:\.${word})*\.(?:${wordNotLock}))`;

export const ref = `(?:(?:${component}/)+${lastComponent}|${lastComponentNotAt})`;

// A path segment or repository name: letters, digits, dots, underscores and
// hyphens, other than exactly . and .. . An owner: letters, digits and
// single hyphens, not at either end. Name lengths are not checked: a name
// too long to exist fails when the workflow runs, as any name that does not
// exist does.
const segment = String.raw`(?:\.{3,}[A-Za-z0-9._-]*|\.{0,2}[A-Za-z0-9_-][A-Za-z0-9._-]*)`;
const owner = "[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*";
const local = String.raw`\./(?:${segment}(?:/${segment})*/?)?`;
const remote = `${owner}/${segment}(?:/${segment})*@${ref}`;

// Optional recipes use the empty string. Required questions reject it.
export const actionReference = `^(?:${local}|${remote})?$`;

// A branch name, as the rehearsal's default branch answer takes it: a ref
// by the rules above. Git also refuses a branch named HEAD or beginning
// with -, which the template stops on, as no lookahead can refuse them here.
export const branchName = `^${ref}$`;

// A pattern as JavaScript reads it, with the u flag.
export const forJavaScript = (pattern) =>
  new RegExp(pattern.replace(/\\x\{([0-9a-f]+)\}/g, "\\u{$1}"), "u");

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(process.argv[2] === "branch" ? branchName : actionReference);
}
