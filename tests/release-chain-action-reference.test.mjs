import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { actionReference, ref } from "../scripts/action-reference-pattern.mjs";
import {
  applied,
  filesIn,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render,
  template,
} from "./fixtures/release-chain/render.mjs";

// The build and formula action answers, github_release_recipe and
// homebrew_formula_recipe: which references the template takes, that the
// refs it takes are the ones Git takes, and that whatever it takes renders
// as one YAML scalar. A recipe is the owner's own code, so a remote one is
// taken at any ref, as the operator ruled for D4 on PR 17.

const sha = "0123456789abcdef0123456789abcdef01234567";

// Each answer, whether the template takes it, and why. The PR lists the
// same table.
export const recipeAnswers = [
  ["./", true, "the action at the repository's root"],
  ["./.github/actions/build-release", true, "a folder of this repository"],
  ["./ci/build/", true, "a folder, with a trailing slash"],
  ["./ci/...build", true, "a folder beginning with three dots"],
  ["./...", true, "a folder of three dots"],
  [
    "example-org/example-build/a/...folder@main",
    true,
    "a remote folder beginning with three dots",
  ],
  ["example-org/...repo@main", true, "a repository beginning with three dots"],
  ["example-org/example-build@v1", true, "a tag"],
  ["example-org/example-build@main", true, "a branch"],
  [`example-org/example-build@${sha}`, true, "a commit"],
  ["example-org/example-build@v1.2.3+build.7", true, "a tag with +"],
  [
    "example-org/actions/formula@releases/v2",
    true,
    "a folder, at a ref with a slash",
  ],
  ["ex-ample/my.repo_1/sub/dir@v2", true, "names with -, ., _ and folders"],
  ["example-org/example-build@lock", true, "a ref named lock"],
  [
    "example-org/example-build@v1.lock.1",
    true,
    ".lock not at a component's end",
  ],
  [
    "example-org/example-build@a./b",
    true,
    "a dot ending a component other than the last",
  ],
  ["example-org/example-build@x@y", true, "@ not followed by {"],
  ["example-org/example-build@{x}", true, "{ not after @"],
  [
    'example-org/example-build@v1"#2',
    true,
    "a quote and a hash, which Git allows",
  ],
  ["example-org/example-build@é", true, "a character beyond ASCII"],
  ["example-org/example-build@release..candidate", false, "a ref with .."],
  ["example-org/example-build@.", false, "a ref that is a dot"],
  [
    "example-org/example-build@.hidden",
    false,
    "a component beginning with a dot",
  ],
  ["example-org/example-build@v1.lock", false, "a ref ending with .lock"],
  [
    "example-org/example-build@releases/v1.lock",
    false,
    "a component ending with .lock",
  ],
  ["example-org/example-build@v1.", false, "a ref ending with a dot"],
  ["example-org/example-build@v1/", false, "a ref ending with a slash"],
  ["example-org/example-build@/v1", false, "a ref beginning with a slash"],
  ["example-org/example-build@a//b", false, "a ref with //"],
  ["example-org/example-build@a@{1}", false, "a ref with @{"],
  ["example-org/example-build@@", false, "the ref @"],
  ["example-org/example-build@", false, "an empty ref"],
  ["example-org/example-build@a b", false, "a ref with a space"],
  ["example-org/example-build@a:b", false, "a ref with a colon"],
  ["example-org/example-build@a~1", false, "a ref with ~"],
  ["example-org/example-build@a^", false, "a ref with ^"],
  ["example-org/example-build@a?", false, "a ref with ?"],
  ["example-org/example-build@a*", false, "a ref with *"],
  ["example-org/example-build@a[b", false, "a ref with ["],
  ["example-org/example-build@a\\b", false, "a ref with a backslash"],
  ["example-org/example-build@v1\tx", false, "a ref with a control character"],
  [
    "example-org/example-build@v1\nuses: evil/action@v1",
    false,
    "a newline, which would add a line to the workflow",
  ],
  ["example-org/example-build", false, "a remote action with no @ and ref"],
  ["example-build@v1", false, "no owner"],
  ["https://github.com/example-org/example-build@v1", false, "a URL"],
  ["ci/build", false, "a local folder without ./"],
  [".", false, "a dot, not ./"],
  ["./..", false, "a folder outside the repository"],
  ["./a/../b", false, "a .. folder"],
  ["-example/example-build@v1", false, "an owner beginning with a hyphen"],
  ["example-/example-build@v1", false, "an owner ending with a hyphen"],
  ["ex--ample/example-build@v1", false, "an owner with two hyphens in a row"],
  ["example-org/..@v1", false, "a repository named .."],
  ["example-org/./build@v1", false, "a folder named ."],
  ["./ci/.", false, "a local folder named ."],
  ["example-org/example-build/../x@main", false, "a remote folder named .."],
];

const git = (name) =>
  spawnSync("git", ["check-ref-format", "--allow-onelevel", name]).status === 0;
// The ref of a remote answer: what follows its first @.
const refOf = (answer) =>
  answer.startsWith("./") || !answer.includes("@")
    ? undefined
    : answer.slice(answer.indexOf("@") + 1);

const renderIntentional = (answers) => {
  const rendered = applied({ release_model: intentionalModel, ...answers });
  for (const action of ["build-release", "homebrew-formula"]) {
    cpSync(
      fixturePath(`intentional-actions/${action}`),
      join(rendered.target, ".github", "actions", action),
      { recursive: true },
    );
  }
  return rendered;
};

// The value of the uses: line that names the action, read back as YAML
// reads a double-quoted scalar, which JSON's string syntax is.
const usesOf = (release, quotedAnswer) => {
  const line = release
    .split("\n")
    .find((candidate) => candidate.trim() === `uses: ${quotedAnswer}`);
  assert.ok(line, `release.yml has the line uses: ${quotedAnswer}`);
  return JSON.parse(line.trim().slice("uses: ".length));
};

describe("recipe action answers", () => {
  test("template.yml holds the pattern scripts/action-reference-pattern.mjs builds, for both answers", () => {
    const text = readFileSync(join(template, "template.yml"), "utf8");
    const anchored = text.match(/regex: &action-reference '([^']*)'\n/);
    assert.ok(anchored, "the build action's pattern is the anchor");
    assert.equal(anchored[1], actionReference);
    assert.equal(text.match(/regex: \*action-reference\n/g)?.length, 1);
  });

  test("take and refuse the answers the table lists", () => {
    for (const [answer, taken, why] of recipeAnswers) {
      for (const id of ["github_release_recipe", "homebrew_formula_recipe"]) {
        const run = render({
          release_model: intentionalModel,
          ...intentionalAnswers,
          [id]: answer,
        });
        if (taken) {
          assert.equal(run.exit, 0, `${id} takes ${answer}: ${why}`);
          assert.equal(
            usesOf(
              run.text(".github/workflows/release.yml"),
              JSON.stringify(answer),
            ),
            answer,
          );
        } else {
          assert.equal(run.exit, 4, `${id} refuses ${answer}: ${why}`);
          assert.deepEqual(Object.keys(run.result.errors), [id], answer);
          assert.deepEqual(filesIn(run.target), [], answer);
        }
      }
    }
  });

  test("take a ref exactly when Git takes it as a ref name", () => {
    const refPattern = new RegExp(`^${ref}$`);
    // Each ref in the table, then every ref of up to three characters from
    // those the rules turn on.
    const refs = recipeAnswers
      .map(([answer]) => refOf(answer))
      .filter((name) => name !== undefined);
    const alphabet = [..."alock.@{/"];
    let level = [""];
    for (let length = 1; length <= 3; length += 1) {
      level = level.flatMap((prefix) => alphabet.map((c) => prefix + c));
      refs.push(...level);
    }
    const disagreements = refs.filter(
      (name) => refPattern.test(name) !== git(name),
    );
    assert.deepEqual(disagreements, []);
    // The table's verdict for a remote answer is its ref's verdict, except
    // where the owner or repository is what it refuses.
    for (const [answer, taken] of recipeAnswers) {
      const name = refOf(answer);
      if (taken && name !== undefined) assert.ok(git(name), answer);
    }
  });

  test("render any answer they take as one YAML scalar", () => {
    const answer = 'example-org/example-build@v1"#2';
    const rendered = renderIntentional({
      ...intentionalAnswers,
      github_release_recipe: answer,
      homebrew_formula_recipe: `${answer}-formula`,
    });
    const release = rendered.text(".github/workflows/release.yml");
    assert.equal(usesOf(release, JSON.stringify(answer)), answer);
    // The step goes on as before: its with: follows the uses: line.
    const lines = release.split("\n");
    const index = lines.findIndex(
      (line) => line.trim() === `uses: ${JSON.stringify(answer)}`,
    );
    assert.equal(lines[index + 1], "        with:");
    const lint = spawnSync("actionlint", ["-no-color"], {
      cwd: rendered.target,
      encoding: "utf8",
    });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    // A colon or a newline, which could start a key or a line, is refused.
    for (const unsafe of [
      "example-org/example-build@v1: x",
      "example-org/example-build@v1\n        run: echo",
    ]) {
      const refused = render({
        release_model: intentionalModel,
        ...intentionalAnswers,
        github_release_recipe: unsafe,
      });
      assert.equal(refused.exit, 4, unsafe);
      assert.ok(!existsSync(join(refused.target, ".github")), unsafe);
    }
  });
});
