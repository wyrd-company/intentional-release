import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-messages.schema.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addSchema(schema);

const validator = (definition) => {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  assert.ok(validate, `the schema defines ${definition}`);
  return validate;
};

const examples = (definition) => schema.$defs[definition].examples ?? [];

const clone = (value) => structuredClone(value);

// Tags at the edges of Git's ref name rules, including U+2028 and U+2029,
// which a regular expression's "." does not match.
const tagCases = [
  "0.5.1",
  "v1.2.3",
  "intentional@1.2.3",
  "crates/core/v1.0.0",
  "a.lockb",
  "a./b",
  "-x",
  "@",
  "\u00e91.0",
  "release\u2028v1",
  "a\u2029b",
  "\u2028",
  "a.\u2028lock",
  "",
  "v1:2",
  "a..b",
  "x.lock",
  "releases/v1.lock",
  "x.lock/y",
  "a b",
  ".hidden",
  "a/.b",
  "a/",
  "a.",
  "a@{b",
  "a\\b",
  "a~1",
  "a^",
  "a?",
  "a*",
  "a[b",
  "/a",
  "a//b",
  "release\u2028/v1.lock",
  "x\u2029.lock",
  "a\u2028..b",
  "a\u2029/.b",
  "x\u2028.",
  "x\u2029/",
  "a\u2028//b",
  "a\u2029@{b",
  "a\u2028.lock/y",
  "\u2028.lock",
];

describe("release messages schema", () => {
  test("compiles under JSON Schema 2020-12 with unknown keywords refused", () => {
    for (const definition of Object.keys(schema.$defs)) {
      validator(definition);
    }
  });

  test("every example validates against its definition", () => {
    let count = 0;
    for (const [definition, { examples: list = [] }] of Object.entries(
      schema.$defs,
    )) {
      const validate = validator(definition);
      for (const [index, example] of list.entries()) {
        count += 1;
        assert.ok(
          validate(example),
          `${definition} example ${index}: ${ajv.errorsText(validate.errors)}`,
        );
      }
    }
    assert.ok(count > 0, "the schema carries examples");
  });

  test("plan data names release hooks, and each runs as a ran:<hook> step", () => {
    const planData = validator("plan-data");
    const data = clone(
      examples("plan-data").find((example) => example.hooks !== undefined),
    );
    assert.ok(data, "a plan-data example names release hooks");
    assert.ok(planData(data), ajv.errorsText(planData.errors));
    assert.equal(data.workflows["ran:docs"], "run-docs.yml");

    const step = validator("step");
    assert.ok(step("ran:docs"));
    assert.ok(step("ran:product-page"));
    for (const refused of ["ran:", "ran:Docs", "run:docs", "ran:-docs"]) {
      assert.equal(step(refused), false, refused);
    }

    const broken = [
      (hooks) => delete hooks.docs.release_unit,
      (hooks) => delete hooks.docs.follows,
      (hooks) => (hooks.docs.release_unit = "Intentional Docs"),
      (hooks) => (hooks.docs.follows = ["github-release", "github-release"]),
      (hooks) => (hooks["Product Page"] = hooks["product-page"]),
    ];
    for (const breakIt of broken) {
      const changed = clone(data);
      breakIt(changed.hooks);
      assert.equal(planData(changed), false, breakIt.toString());
    }
  });

  test("a release hook's step travels in events, commands and verification requests, at its unit's tag", () => {
    const hookStep = ({ step }) => step?.startsWith("ran:");
    assert.deepEqual(
      examples("event")
        .filter(hookStep)
        .map(({ type }) => type)
        .sort(),
      ["StepFailed", "StepSucceeded"],
    );
    assert.ok(examples("verification-request").some(hookStep));

    const envelopes = examples("envelope").filter(hookStep);
    assert.deepEqual(envelopes.map(({ type }) => type).sort(), [
      "DispatchStep",
      "RerunStep",
      "StepSucceeded",
    ]);
    // A hook is dispatched at its release unit's tag, which is not the
    // release's: its inputs still name the release by its own tag.
    const dispatch = envelopes.find(({ type }) => type === "DispatchStep");
    const release = dispatch.release_id.slice(
      dispatch.release_id.indexOf("/") + 1,
    );
    assert.notEqual(dispatch.body.ref, release);
    assert.deepEqual(dispatch.body.inputs, {
      release,
      step: dispatch.step,
    });
    // Its report names the run and attempt the saga adopts at the
    // Versioned level, from the run's token, at the unit's tag.
    const report = envelopes.find(({ type }) => type === "StepSucceeded");
    assert.equal(report.provenance.ref, `refs/tags/${dispatch.body.ref}`);
    assert.equal(report.id, `${report.provenance.run_id}:1:StepSucceeded`);

    // A release that does not carry a hook's unit has no step for it, and a
    // hook whose followed target the release leaves out follows no target.
    const docsOnly = examples("plan").find(
      ({ units }) => units.length === 1 && units[0].id === "intentional-docs",
    );
    assert.deepEqual(Object.keys(docsOnly.hooks), ["docs"]);
    assert.deepEqual(docsOnly.hooks.docs.follows, []);
    assert.equal(docsOnly.workflows["ran:product-page"], undefined);
  });

  test("Action major-tag plans and build results carry their new fields", () => {
    const plan = clone(
      examples("event").find((event) => event.type === "ReleaseStarted").body
        .plan,
    );
    const target = plan.targets.action;
    assert.equal(target.consumer_path.tag, "0");
    assert.ok(validator("plan")(plan));
    delete target.consumer_path.tag;
    assert.equal(validator("plan")(plan), false);
    delete plan.units;
    assert.ok(validator("plan-data")(plan));

    const built = clone(
      examples("event").find((event) => event.step === "built"),
    );
    assert.ok(validator("event")(built));
    built.body.result.commit = "not-a-sha";
    assert.equal(validator("event")(built), false);
    delete built.body.result.commit;
    assert.ok(validator("event")(built), "older build results remain valid");
  });

  test("an example shows every message", () => {
    const shown = (definition) =>
      new Set(examples(definition).map(({ type }) => type));
    for (const definition of ["event", "envelope"]) {
      const types = schema.$defs[definition].properties.type.enum;
      assert.deepEqual(
        [...shown(definition)].sort(),
        [...types].sort(),
        `${definition} examples cover every type`,
      );
    }
    for (const definition of [
      "plan",
      "plan-data",
      "verification-request",
      "dispatch-check",
      "dispatch-answer",
      "refusal",
    ]) {
      assert.ok(examples(definition).length > 0, `${definition} has examples`);
    }
    assert.deepEqual(
      examples("verification-answer")
        .map(({ answer }) => answer)
        .sort(),
      ["run", "stop"],
    );
    assert.deepEqual(
      examples("dispatch-inputs").map((inputs) => Object.keys(inputs).sort()),
      [["release", "step"], ["release"]],
    );
  });

  test("the tag grammar refuses exactly the tags Git refuses", () => {
    const tag = validator("tag");
    for (const name of tagCases) {
      const git = spawnSync("git", ["check-ref-format", `refs/tags/${name}`]);
      assert.ok(
        git.status === 0 || git.status === 1,
        `git check-ref-format ran: ${git.error ?? git.stderr}`,
      );
      assert.equal(
        tag(name),
        git.status === 0,
        `tag and git check-ref-format agree on ${JSON.stringify(name)}`,
      );
    }
    assert.ok(tagCases.some((name) => tag(name)));
    assert.ok(tagCases.some((name) => !tag(name)));
  });

  test("a release id's tag follows the tag grammar", () => {
    const tag = validator("tag");
    const releaseId = validator("release-id");
    // Git sets no length limit; the tag grammar stops at 255 characters.
    for (const name of [...tagCases, "t".repeat(255), "t".repeat(256)]) {
      assert.equal(
        releaseId(`812345678/${name}`),
        tag(name),
        `release id and tag agree on ${JSON.stringify(name)}`,
      );
    }
  });

  test("a plan's data is the plan without its release units", () => {
    const planData = validator("plan-data");
    const plan = validator("plan");
    const plans = [
      ...examples("plan"),
      ...examples("event")
        .filter(({ type }) => type === "ReleaseStarted")
        .map(({ body }) => body.plan),
    ];
    for (const example of plans) {
      const { units, ...data } = example;
      assert.ok(units.length > 0);
      assert.ok(planData(data), ajv.errorsText(planData.errors));
      assert.equal(plan(data), false, "a plan needs its release units");
    }
    for (const data of examples("plan-data")) {
      assert.equal(plan(data), false, "plan data carries no release units");
    }
  });
});

const releaseStarted = examples("event").find(
  ({ type }) => type === "ReleaseStarted",
);
const built = examples("event").find(({ step }) => step === "built");
const stepFailed = examples("event").find(({ type }) => type === "StepFailed");
const gatedPlan = examples("plan").find((plan) => plan.level === "gated");
const envelopes = Object.fromEntries(
  examples("envelope").map((envelope) => [envelope.type, envelope]),
);

// Each case breaks one rule of a valid example. It names the definition, the
// instance location and the keyword the failure must report.
const invalid = [
  {
    name: "ReleaseStarted names a step",
    definition: "event",
    message: { ...clone(releaseStarted), step: "built" },
    path: "/step",
    keyword: "false schema",
  },
  {
    name: "ReleaseStarted without a plan",
    definition: "event",
    message: { ...clone(releaseStarted), body: {} },
    path: "/body",
    keyword: "required",
  },
  {
    name: "an event without its release",
    definition: "event",
    message: (({ release, ...rest }) => rest)(clone(stepFailed)),
    path: "",
    keyword: "required",
  },
  {
    name: "an event type a workflow does not send",
    definition: "event",
    message: { ...clone(stepFailed), type: "RetryRequested" },
    path: "/type",
    keyword: "enum",
  },
  {
    name: "a step with no environment or target",
    definition: "event",
    message: { ...clone(stepFailed), step: "smoked" },
    path: "/step",
    keyword: "pattern",
  },
  {
    name: "the result of built without its targets",
    definition: "event",
    message: { ...clone(built), body: { result: {} } },
    path: "/body/result",
    keyword: "required",
  },
  {
    name: "a staged target with both files and images",
    definition: "event",
    message: (() => {
      const message = clone(built);
      message.body.result.targets.npm.images = [
        {
          reference: "ghcr.io/example-org/tool:candidate",
          digest: `sha256:${"a".repeat(64)}`,
        },
      ];
      return message;
    })(),
    path: "/body/result/targets/npm",
    keyword: "oneOf",
  },
  {
    name: "a staged file digest in uppercase",
    definition: "event",
    message: (() => {
      const message = clone(built);
      message.body.result.targets.npm.files[0].sha256 = "A".repeat(64);
      return message;
    })(),
    path: "/body/result/targets/npm/files/0/sha256",
    keyword: "pattern",
  },
  {
    name: "StepSucceeded for approved",
    definition: "event",
    message: { ...clone(stepFailed), type: "StepSucceeded", step: "approved" },
    path: "/step",
    keyword: "not",
  },
  {
    name: "StepFailed with a successful job",
    definition: "event",
    message: {
      ...clone(stepFailed),
      body: { result: { job_result: "success" } },
    },
    path: "/body/result/job_result",
    keyword: "enum",
  },
  {
    name: "a release tag with a colon",
    definition: "event",
    message: { ...clone(stepFailed), release: "release:0.6.0" },
    path: "/release",
    keyword: "pattern",
  },
  {
    name: "a Gated plan with no approval path",
    definition: "plan",
    message: (({ approval, ...rest }) => rest)(clone(gatedPlan)),
    path: "",
    keyword: "required",
  },
  {
    name: "a Tracked plan with an approval path",
    definition: "plan",
    message: {
      ...clone(gatedPlan),
      level: "tracked",
      gates: gatedPlan.gates.filter((gate) => gate !== "approval"),
    },
    path: "/approval",
    keyword: "false schema",
  },
  {
    name: "a plan without the release-order gate",
    definition: "plan",
    message: {
      ...clone(gatedPlan),
      gates: gatedPlan.gates.filter((gate) => gate !== "release-order"),
    },
    path: "/gates",
    keyword: "contains",
  },
  {
    name: "a release unit version with a v prefix",
    definition: "plan",
    message: (() => {
      const plan = clone(gatedPlan);
      plan.units[0].version = "v4.2.0";
      return plan;
    })(),
    path: "/units/0/version",
    keyword: "pattern",
  },
  {
    name: "a publish target of an unknown kind",
    definition: "plan",
    message: (() => {
      const plan = clone(gatedPlan);
      plan.targets.ghcr.kind = "ftp";
      return plan;
    })(),
    path: "/targets/ghcr/kind",
    keyword: "enum",
  },
  {
    name: "a registry target that names no package",
    definition: "plan",
    message: (() => {
      const plan = clone(gatedPlan);
      delete plan.targets.ghcr.consumer_path.packages;
      return plan;
    })(),
    path: "/targets/ghcr/consumer_path",
    keyword: "required",
  },
  {
    name: "a package index target with no path",
    definition: "plan-data",
    message: (() => {
      const data = clone(releaseStarted.body.plan);
      delete data.units;
      delete data.targets.homebrew.consumer_path.path;
      return data;
    })(),
    path: "/targets/homebrew/consumer_path",
    keyword: "required",
  },
  {
    name: "a step whose workflow file is not YAML",
    definition: "plan",
    message: (() => {
      const plan = clone(gatedPlan);
      plan.workflows.built = "release.sh";
      return plan;
    })(),
    path: "/workflows/built",
    keyword: "pattern",
  },
  {
    name: "dispatch inputs with an input a workflow does not declare",
    definition: "dispatch-inputs",
    message: { release: "0.6.0", step: "built", environment: "staging" },
    path: "",
    keyword: "oneOf",
  },
  {
    name: "a dispatch verification request with no step",
    definition: "verification-request",
    message: { release: "0.6.0" },
    path: "",
    keyword: "required",
  },
  {
    name: "a stop answer without its reason",
    definition: "verification-answer",
    message: { answer: "stop" },
    path: "",
    keyword: "required",
  },
  {
    name: "a dispatch verification answer other than run or stop",
    definition: "verification-answer",
    message: { answer: "wait" },
    path: "/answer",
    keyword: "enum",
  },
  {
    name: "a refusal with an unknown error",
    definition: "refusal",
    message: { error: "teapot", detail: "short and stout" },
    path: "/error",
    keyword: "enum",
  },
  {
    name: "an envelope with a repository id as a string",
    definition: "envelope",
    message: { ...clone(envelopes.StepFailed), repository_id: "812345678" },
    path: "/repository_id",
    keyword: "type",
  },
  {
    name: "a workflow event whose id is not run, attempt and type",
    definition: "envelope",
    message: { ...clone(envelopes.StepFailed), id: "19876551234:StepFailed" },
    path: "/id",
    keyword: "pattern",
  },
  {
    name: "a workflow event without provenance",
    definition: "envelope",
    message: (({ provenance, ...rest }) => rest)(clone(envelopes.StepFailed)),
    path: "",
    keyword: "required",
  },
  {
    name: "RetryRequested with a workflow's provenance",
    definition: "envelope",
    message: {
      ...clone(envelopes.RetryRequested),
      provenance: clone(envelopes.StepFailed.provenance),
    },
    path: "/provenance",
    keyword: "required",
  },
  {
    name: "approve.yml's ReleaseApproved without its step",
    definition: "event",
    message: (({ step, ...rest }) => rest)(
      clone(examples("event").find(({ type }) => type === "ReleaseApproved")),
    ),
    path: "",
    keyword: "required",
  },
  {
    name: "a button press's ReleaseApproved that names a step",
    definition: "envelope",
    message: { ...clone(envelopes.ReleaseApproved), step: "approved" },
    path: "/step",
    keyword: "false schema",
  },
  {
    name: "a command sent as an event",
    definition: "envelope",
    message: { ...clone(envelopes.DispatchStep), kind: "event" },
    path: "/kind",
    keyword: "const",
  },
  {
    name: "a Reminder that names a step and a target",
    definition: "envelope",
    message: { ...clone(envelopes.Reminder), step: "published:npm" },
    path: "",
    keyword: "oneOf",
  },
  {
    name: "a release id whose tag Git refuses",
    definition: "envelope",
    message: {
      ...clone(envelopes.StepFailed),
      release_id: "812345678/releases/v1.lock",
    },
    path: "/release_id",
    keyword: "pattern",
  },
  {
    name: "a release id whose tag hides .lock behind a line separator",
    definition: "envelope",
    message: {
      ...clone(envelopes.StepFailed),
      release_id: "812345678/release\u2028/v1.lock",
    },
    path: "/release_id",
    keyword: "pattern",
  },
  {
    name: "a release tag that hides .lock behind a line separator",
    definition: "event",
    message: { ...clone(stepFailed), release: "release\u2029/v1.lock" },
    path: "/release",
    keyword: "pattern",
  },
  {
    name: "an envelope time that is not RFC 3339",
    definition: "envelope",
    message: { ...clone(envelopes.StepFailed), occurred_at: "yesterday" },
    path: "/occurred_at",
    keyword: "pattern",
  },
];

describe("release messages schema refuses", () => {
  for (const { name, definition, message, path, keyword } of invalid) {
    test(name, () => {
      const validate = validator(definition);
      assert.equal(validate(message), false, "the message is refused");
      const reported = validate.errors.map(
        (error) => `${error.instancePath} ${error.keyword}`,
      );
      assert.ok(
        validate.errors.some(
          (error) => error.instancePath === path && error.keyword === keyword,
        ),
        `expected ${path} ${keyword}, got ${reported.join(", ")}`,
      );
    });
  }
});
