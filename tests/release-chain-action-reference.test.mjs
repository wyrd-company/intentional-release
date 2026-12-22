import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  actionReference,
  forJavaScript,
  ref,
} from "../scripts/action-reference-pattern.mjs";
import {
  applied,
  filesIn,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render,
  template,
} from "./fixtures/release-chain/render.mjs";

// The build, smoke, formula and announcement recipes share one pattern.
// A recipe is the owner's
// own code, so a remote one is taken at any ref, as the operator ruled for
// D4 on PR 17. These tests check that the refs the pattern takes are the
// ones Git takes, that Toha takes exactly what the pattern takes, and that
// every answer it takes reads back from the rendered workflow, through a
// YAML parser, as exactly itself.

const sha = "0123456789abcdef0123456789abcdef01234567";

// Each answer, whether the template takes it, and why. The PR lists the
// same table.
export const recipeAnswers = [
  ["./", true, "the action at the repository's root"],
  ["./.github/actions/build-release", true, "a folder of this repository"],
  ["./ci/build/", true, "a folder, with a trailing slash"],
  ["./ci/...build", true, "a folder beginning with three dots"],
  ["./...", true, "a folder of three dots"],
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
  [
    "example-org/example-build/a/...folder@main",
    true,
    "a remote folder beginning with three dots",
  ],
  ["example-org/...repo@main", true, "a repository beginning with three dots"],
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
  ["example-org/example-build@\u{1F600}", true, "a character beyond U+FFFF"],
  [
    "example-org/example-build@a\u00A0b",
    true,
    "U+00A0, the first character YAML carries after the C1 controls",
  ],
  [
    "example-org/example-build@a\u2027b",
    true,
    "U+2027, beside the line separator",
  ],
  [
    "example-org/example-build@a\u202Ab",
    true,
    "U+202A, beside the paragraph separator",
  ],
  [
    "example-org/example-build@a\uD7FFb",
    true,
    "U+D7FF, the last before the surrogates",
  ],
  [
    "example-org/example-build@a\uE000b",
    true,
    "U+E000, the first after the surrogates",
  ],
  [
    "example-org/example-build@a\uFEFFb",
    true,
    "U+FEFF, a byte order mark inside the ref",
  ],
  [
    "example-org/example-build@a\uFFFDb",
    true,
    "U+FFFD, the last before U+FFFE",
  ],
  [
    "example-org/example-build@\u{10FFFF}",
    true,
    "U+10FFFF, the last code point",
  ],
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
  [
    "example-org/example-build@a\u007Fz",
    false,
    "DEL, which Git and YAML refuse",
  ],
  [
    "example-org/example-build@a\u0080z",
    false,
    "U+0080, a C1 control, which YAML cannot carry",
  ],
  [
    "example-org/example-build@a\u0085z",
    false,
    "U+0085, a line break to YAML 1.1 readers",
  ],
  ["example-org/example-build@a\u009Fz", false, "U+009F, the last C1 control"],
  [
    "example-org/example-build@a\u2028z",
    false,
    "U+2028, a line break to YAML 1.1 readers",
  ],
  [
    "example-org/example-build@a\u2029z",
    false,
    "U+2029, a line break to YAML 1.1 readers",
  ],
  [
    "example-org/example-build@a\uFFFEz",
    false,
    "U+FFFE, which YAML cannot carry",
  ],
  [
    "example-org/example-build@a\uFFFFz",
    false,
    "U+FFFF, which YAML cannot carry",
  ],
  [
    "example-org/example-build@a\uD800z",
    false,
    "a lone surrogate, which no JSON or YAML answer can hold",
  ],
  ["example-org/example-build", false, "a remote action with no @ and ref"],
  ["example-build@v1", false, "no owner"],
  ["https://github.com/example-org/example-build@v1", false, "a URL"],
  ["ci/build", false, "a local folder without ./"],
  [".", false, "a dot, not ./"],
  ["./..", false, "a folder outside the repository"],
  ["./a/../b", false, "a .. folder"],
  ["./ci/.", false, "a local folder named ."],
  ["-example/example-build@v1", false, "an owner beginning with a hyphen"],
  ["example-/example-build@v1", false, "an owner ending with a hyphen"],
  ["ex--ample/example-build@v1", false, "an owner with two hyphens in a row"],
  ["example-org/..@v1", false, "a repository named .."],
  ["example-org/./build@v1", false, "a folder named ."],
  ["example-org/example-build/../x@main", false, "a remote folder named .."],
];

const pattern = forJavaScript(actionReference);

// An answer as a message shows it, with every character outside printable
// ASCII written as \u{...}, so none is hidden.
const show = (answer) =>
  `"${[...answer]
    .map((character) => {
      const code = character.codePointAt(0);
      return code > 0x20 && code < 0x7f && character !== '"'
        ? character
        : `\\u{${code.toString(16).toUpperCase()}}`;
    })
    .join("")}"`;
const refPattern = forJavaScript(`^${ref}$`);

// Characters YAML carries literally in a double-quoted scalar: YAML 1.2's
// printable set, less the C0 controls an answer could hold, and less
// U+0085, U+2028 and U+2029, which YAML 1.1 readers take as line breaks.
const yamlCarries = (text) =>
  [...text].every((character) => {
    const code = character.codePointAt(0);
    return (
      code >= 0x20 &&
      !(code >= 0x7f && code <= 0x9f) &&
      code !== 0x2028 &&
      code !== 0x2029 &&
      !(code >= 0xd800 && code <= 0xdfff) &&
      code !== 0xfffe &&
      code !== 0xffff
    );
  });
// Whether the template takes an answer. JavaScript's u flag reads a lone
// surrogate as a character the pattern allows, but Toha never sees one: no
// JSON or YAML answers document can hold it.
const takes = (answer) =>
  answer !== "" && !/\p{Surrogate}/u.test(answer) && pattern.test(answer);

const git = (name) =>
  spawnSync("git", ["check-ref-format", "--allow-onelevel", name]).status === 0;
// The ref of a remote answer: what follows its first @.
const refOf = (answer) =>
  answer.startsWith("./") || !answer.includes("@")
    ? undefined
    : answer.slice(answer.indexOf("@") + 1);

const renderIntentional = (answers) => {
  const rendered = applied({ release_model: intentionalModel, ...answers });
  for (const action of [
    "announce-release",
    "build-release",
    "homebrew-formula",
    "smoke-release",
  ]) {
    cpSync(
      fixturePath(`intentional-actions/${action}`),
      join(rendered.target, ".github", "actions", action),
      { recursive: true },
    );
  }
  return rendered;
};

// Read the uses: values as YAML after Toha renders each recipe answer.
const usesValues = (target) =>
  [
    [
      "build.yml",
      '[(.jobs.build.steps[] | select(.name == "Build") | .uses), (.jobs.prepare.steps[] | select(.name == "Write the Homebrew formula") | .uses)]',
    ],
    [
      "smoke.yml",
      '[(.jobs.binaries.steps[] | select(.name == "Install and test the staged build") | .uses)]',
    ],
    [
      "announce.yml",
      '[.jobs.announce.steps[] | select(.name == "Send the announcement") | .uses]',
    ],
  ].flatMap(([file, query]) => {
    const yq = spawnSync(
      "yq",
      ["--output-format=json", query, join(target, ".github/workflows", file)],
      { encoding: "utf8" },
    );
    assert.equal(yq.status, 0, `yq reads ${file}: ${yq.stderr}`);
    return JSON.parse(yq.stdout);
  });

const actionlint = (target) => {
  for (const action of [
    "announce-release",
    "build-release",
    "homebrew-formula",
    "smoke-release",
  ]) {
    cpSync(
      fixturePath(`intentional-actions/${action}`),
      join(target, ".github", "actions", action),
      { recursive: true },
    );
  }
  return spawnSync(
    "actionlint",
    [
      "-no-color",
      ".github/workflows/build.yml",
      ".github/workflows/smoke.yml",
      ".github/workflows/announce.yml",
    ],
    {
      cwd: target,
      encoding: "utf8",
    },
  );
};

// Gives the same answer to each recipe question. Toha takes it exactly
// when the pattern does. Each rendered uses: value then reads back through
// yq as that answer. A refused answer writes no files.
const checkAnswer = (answer, { lint = false } = {}) => {
  const taken = takes(answer);
  const run = render({
    release_model: intentionalModel,
    ...intentionalAnswers,
    github_release_recipe: answer,
    github_release_smoke_recipe: answer,
    homebrew_formula_recipe: answer,
    announce_recipe: answer,
  });
  const shown = show(answer);
  if (taken) {
    assert.equal(run.exit, 0, `Toha takes ${shown}`);
    assert.deepEqual(
      usesValues(run.target),
      [answer, answer, answer, answer],
      shown,
    );
    if (lint) {
      const result = actionlint(run.target);
      assert.equal(result.status, 0, `${shown}: ${result.stdout}`);
    }
  } else {
    assert.notEqual(run.exit, 0, `Toha refuses ${shown}`);
    if (run.exit === 4) {
      for (const id of Object.keys(run.result.errors)) {
        assert.ok(
          [
            "github_release_recipe",
            "github_release_smoke_recipe",
            "homebrew_formula_recipe",
            "announce_recipe",
          ].includes(id),
          `${shown}: ${id}`,
        );
      }
    }
    assert.deepEqual(filesIn(run.target), [], shown);
  }
  return taken;
};

// A deterministic stream of answers, so a failure names its seed: mostly
// remote answers whose folders and refs mix ASCII, the characters around
// the refused ranges, a sample of other printable characters, and the
// characters the ref rules turn on.
const generatedAnswers = (count, seed) => {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = (items) => items[Math.floor(random() * items.length)];
  const ascii = Array.from({ length: 95 }, (_, i) =>
    String.fromCharCode(32 + i),
  );
  const neighbours = [
    0x7e, 0x7f, 0x80, 0x84, 0x85, 0x86, 0x9f, 0xa0, 0x2027, 0x2028, 0x2029,
    0x202a, 0xd7ff, 0xe000, 0xfeff, 0xfffd, 0xfffe, 0xffff, 0x10000, 0x10ffff,
  ].map((code) => String.fromCodePoint(code));
  const printable = [
    ..."é\u00DF\u4E2D\u{1F600}\u0301\u200B\u202E\u00AD\u3000\uFF1A",
  ];
  const structural = [..."alock.@{/-_0"];
  const segmentCharacters = [..."ab.-_"];
  const refCharacter = () => {
    const roll = random();
    if (roll < 0.5) return pick(structural);
    if (roll < 0.75) return pick(ascii);
    if (roll < 0.88) return pick(printable);
    return pick(neighbours);
  };
  const run = (characters, min, max) =>
    Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () =>
      pick(characters),
    ).join("");
  const answers = [];
  for (let index = 0; index < count; index += 1) {
    const folders = Array.from({ length: Math.floor(random() * 3) }, () =>
      run(segmentCharacters, 1, 5),
    );
    if (random() < 0.15) {
      answers.push(`./${folders.join("/")}`);
      continue;
    }
    const refText = Array.from(
      { length: 1 + Math.floor(random() * 8) },
      refCharacter,
    ).join("");
    answers.push(
      [
        pick(["example-org", "o", "ex-ample"]),
        run(segmentCharacters, 1, 5),
        ...folders,
      ]
        .join("/")
        .concat(`@${refText}`),
    );
  }
  return answers;
};

describe("recipe action answers", () => {
  test("template.yml holds the pattern scripts/action-reference-pattern.mjs builds, for all recipe answers", () => {
    const text = readFileSync(join(template, "template.yml"), "utf8");
    const anchored = text.match(/regex: &action-reference '([^']*)'\n/);
    assert.ok(anchored, "the build action's pattern is the anchor");
    assert.equal(anchored[1], actionReference);
    assert.equal(text.match(/regex: \*action-reference\n/g)?.length, 10);
  });

  test("take and refuse the answers the table lists, each reading back as itself", () => {
    for (const [answer, taken, why] of recipeAnswers) {
      assert.equal(takes(answer), taken, `${show(answer)}: ${why}`);
      checkAnswer(answer, { lint: taken && /[^\x20-\x7e]/.test(answer) });
    }
  });

  test("every answer the pattern takes renders as exactly itself, and Toha refuses every other", () => {
    const answers = generatedAnswers(220, 20261206);
    let taken = 0;
    for (const [index, answer] of answers.entries()) {
      if (checkAnswer(answer, { lint: index % 20 === 0 })) taken += 1;
    }
    // Neither side of the property is vacuous.
    assert.ok(taken >= 60, `${taken} of ${answers.length} taken`);
    assert.ok(
      answers.length - taken >= 60,
      `${answers.length - taken} refused`,
    );
  });

  test("take a ref exactly when Git takes it as a ref name and YAML carries it", () => {
    // Each ref in the table, then every ref of up to three characters from
    // those the rules turn on.
    const refs = recipeAnswers
      .map(([answer]) => refOf(answer))
      .filter((name) => name !== undefined && !/\p{Surrogate}/u.test(name));
    const alphabet = [..."alock.@{/"];
    let level = [""];
    for (let length = 1; length <= 3; length += 1) {
      level = level.flatMap((prefix) => alphabet.map((c) => prefix + c));
      refs.push(...level);
    }
    const disagreements = refs.filter(
      (name) => refPattern.test(name) !== (git(name) && yamlCarries(name)),
    );
    assert.deepEqual(disagreements, []);
  });

  test("render any answer they take as one YAML scalar", () => {
    const answer = 'example-org/example-build@v1"#2';
    const rendered = renderIntentional({
      ...intentionalAnswers,
      github_release_recipe: answer,
      github_release_smoke_recipe: `${answer}-smoke`,
      homebrew_formula_recipe: `${answer}-formula`,
      announce_recipe: `${answer}-announce`,
    });
    assert.deepEqual(usesValues(rendered.target), [
      answer,
      `${answer}-formula`,
      `${answer}-smoke`,
      `${answer}-announce`,
    ]);
    // The step goes on as before: its with: follows the uses: line.
    const lines = rendered.text(".github/workflows/build.yml").split("\n");
    const index = lines.findIndex(
      (line) => line.trim() === `uses: ${JSON.stringify(answer)}`,
    );
    assert.equal(lines[index + 1], "        with:");
    // actionlint 1.7.12 does not know the concurrency key queue, which the
    // standalone chain sets and GitHub accepts (rhysd/actionlint#654).
    const lint = spawnSync(
      "actionlint",
      [
        "-no-color",
        "-ignore",
        'unexpected key "queue" for "concurrency" section',
      ],
      { cwd: rendered.target, encoding: "utf8" },
    );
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
