import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v4.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const v3Schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v3.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const v2Schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v2.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const v1Schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v1.json",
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

const tagCases = [
  "0.6.0",
  "v1.2.3",
  "docs@0.2.0",
  "crates/core/v1.0.0",
  "a.lockb",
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
];

describe("release approval schema", () => {
  test("compiles every definition under JSON Schema 2020-12", () => {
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

  test("every top-level contract type has examples", () => {
    for (const definition of [
      "approval-request",
      "abandon-request",
      "promote-dispatch-inputs",
      "abandon-dispatch-inputs",
      "refusal",
      "plan-data",
      "plan",
      "staged-files",
      "workflow-provenance",
    ]) {
      assert.ok(examples(definition).length > 0, `${definition} has examples`);
    }
  });

  test("tag grammar agrees with git check-ref-format", () => {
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
  });
});

const approvalRequest = examples("approval-request")[0];
const promoteInputs = examples("promote-dispatch-inputs")[0];
const abandonInputs = examples("abandon-dispatch-inputs")[0];

// The example plan with a Dev Container Feature target that follows npm.
const featurePlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets["devcontainer-feature"] = {
    kind: "devcontainer-feature",
    release_unit: "truename",
    follows: ["npm"],
    consumer_path: {
      registry: "ghcr.io",
      namespace: "wyrd-company/truename-features",
      feature_id: "truename",
      ...consumerPath,
    },
  };
  return plan;
};

test("a plan with a Dev Container Feature target conforms", () => {
  const validate = validator("plan");
  assert.ok(validate(featurePlan()), ajv.errorsText(validate.errors));
});

// The example plan with a Linux packages target.
const linuxPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets["linux-packages"] = {
    kind: "linux-packages",
    release_unit: "truename",
    follows: ["github-release"],
    consumer_path: {
      packages: ["truename"],
      architectures: ["amd64", "arm64"],
      apt: {
        url: "https://packages.example.com/apt",
        suite: "stable",
        component: "main",
        key: "https://packages.example.com/key.asc",
      },
      rpm: { repository_file: "https://packages.example.com/truename.repo" },
      aur: { packages: ["truename-bin"] },
      ...consumerPath,
    },
  };
  return plan;
};

test("a plan with a Linux packages target conforms with either repository", () => {
  const validate = validator("plan");
  for (const consumerPath of [
    {},
    { apt: undefined },
    { rpm: undefined, aur: undefined },
  ]) {
    const plan = JSON.parse(JSON.stringify(linuxPlan(consumerPath)));
    assert.ok(validate(plan), ajv.errorsText(validate.errors));
  }
});

const pypiPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets.pypi = {
    kind: "pypi",
    release_unit: "truename",
    follows: [],
    consumer_path: {
      registry: "https://pypi.org",
      packages: ["sample-sdk"],
      ...consumerPath,
    },
  };
  return plan;
};

const nugetPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets.nuget = {
    kind: "nuget",
    release_unit: "truename",
    follows: [],
    consumer_path: {
      registry: "https://api.nuget.org/v3/index.json",
      packages: ["Community.NServiceBus.Transport.Nats"],
      ...consumerPath,
    },
  };
  return plan;
};

test("a plan with PyPI or NuGet targets conforms", () => {
  const validate = validator("plan");
  assert.ok(validate(pypiPlan()), ajv.errorsText(validate.errors));
  assert.ok(
    validate(pypiPlan({ registry: "https://test.pypi.org" })),
    ajv.errorsText(validate.errors),
  );
  assert.ok(validate(nugetPlan()), ajv.errorsText(validate.errors));
});

const scoopPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets.scoop = {
    kind: "scoop",
    release_unit: "truename",
    follows: ["github-release"],
    consumer_path: {
      repository: "wyrd-company/scoop-tools",
      path: "bucket/truename.json",
      ...consumerPath,
    },
  };
  return plan;
};

const wingetPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets.winget = {
    kind: "winget",
    release_unit: "truename",
    follows: ["github-release"],
    consumer_path: {
      repository: "microsoft/winget-pkgs",
      package_identifier: "WyrdCompany.Truename",
      ...consumerPath,
    },
  };
  return plan;
};

const chocolateyPlan = (consumerPath = {}) => {
  const plan = clone(approvalRequest.plan);
  plan.targets.chocolatey = {
    kind: "chocolatey",
    release_unit: "truename",
    follows: ["github-release"],
    consumer_path: {
      registry: "https://community.chocolatey.org/api/v2/",
      packages: ["truename"],
      ...consumerPath,
    },
  };
  return plan;
};

test("a plan with Scoop, WinGet, or Chocolatey targets conforms", () => {
  const validate = validator("plan");
  assert.ok(validate(scoopPlan()), ajv.errorsText(validate.errors));
  assert.ok(validate(wingetPlan()), ajv.errorsText(validate.errors));
  assert.ok(validate(chocolateyPlan()), ajv.errorsText(validate.errors));
});

for (const definition of ["plan", "plan-data"]) {
  describe(`${definition} deployment shape`, () => {
    const deployPlan = examples(definition).find(({ deploy }) => deploy);
    const publishPlan = examples(definition)[0];

    test("accepts the deployment example and an explicit empty list for publish-only plans", () => {
      const validate = validator(definition);
      assert.ok(validate(deployPlan), ajv.errorsText(validate.errors));
      assert.ok(
        validate({ ...publishPlan, environments: [] }),
        ajv.errorsText(validate.errors),
      );
    });

    const { environments, ...withoutEnvironments } = deployPlan;
    const invalidDeployment = [
      ["missing environments", withoutEnvironments, "", "required"],
      [
        "one environment",
        { ...deployPlan, environments: ["production"] },
        "/environments",
        "minItems",
      ],
      [
        "no production",
        { ...deployPlan, environments: ["test", "staging"] },
        "/environments",
        "contains",
      ],
      [
        "duplicate environments",
        { ...deployPlan, environments: ["staging", ...environments] },
        "/environments",
        "uniqueItems",
      ],
      [
        "null environments",
        { ...deployPlan, environments: null },
        "/environments",
        "type",
      ],
      [
        "invalid environment name",
        { ...deployPlan, environments: ["bad_name", "production"] },
        "/environments/0",
        "pattern",
      ],
      [
        "overlong environment name",
        { ...deployPlan, environments: ["a".repeat(64), "production"] },
        "/environments/0",
        "pattern",
      ],
      [
        "environments without a deploy target",
        { ...publishPlan, environments },
        "/environments",
        "maxItems",
      ],
      [
        "unknown deploy kind",
        {
          ...deployPlan,
          deploy: { ...deployPlan.deploy, kind: "cloudflare-pages" },
        },
        "/deploy/kind",
        "enum",
      ],
      [
        "missing deploy unit",
        { ...deployPlan, deploy: { kind: "cloudflare-worker" } },
        "/deploy",
        "required",
      ],
      [
        "invalid deploy unit name",
        {
          ...deployPlan,
          deploy: { ...deployPlan.deploy, release_unit: "Bad/unit" },
        },
        "/deploy/release_unit",
        "pattern",
      ],
      [
        "null deploy target",
        { ...deployPlan, deploy: null },
        "/deploy",
        "type",
      ],
      [
        "malformed deployment step",
        {
          ...deployPlan,
          workflows: {
            ...deployPlan.workflows,
            "deployed:bad_name": "deploy-cloudflare-worker.yml",
          },
        },
        "/workflows",
        "propertyNames",
      ],
    ];
    for (const [name, message, path, keyword] of invalidDeployment) {
      test(`refuses ${name}`, () => {
        const validate = validator(definition);
        assert.equal(validate(message), false);
        assert.ok(
          validate.errors.some(
            (error) => error.instancePath === path && error.keyword === keyword,
          ),
          `expected ${path} ${keyword}, got ${JSON.stringify(validate.errors)}`,
        );
      });
    }

    const pagesPlan = examples(definition).find(
      ({ deploy }) => deploy?.kind === "github-pages",
    );
    test("accepts github-pages deployment with and without smoked:github-pages", () => {
      const validate = validator(definition);
      assert.ok(pagesPlan, `${definition} carries a github-pages example`);
      assert.ok(validate(pagesPlan), ajv.errorsText(validate.errors));
      const withoutSmoke = clone(pagesPlan);
      delete withoutSmoke.workflows["smoked:github-pages"];
      assert.ok(validate(withoutSmoke), ajv.errorsText(validate.errors));
    });

    for (const [name, message, path, keyword] of [
      [
        "github-pages with staging environment",
        { ...pagesPlan, environments: ["staging", "github-pages"] },
        "/environments",
        "const",
      ],
      [
        "github-pages with production environment",
        { ...pagesPlan, environments: ["production"] },
        "/environments",
        "const",
      ],
    ]) {
      test(`refuses ${name}`, () => {
        const validate = validator(definition);
        assert.equal(validate(message), false);
        assert.ok(
          validate.errors.some(
            (error) => error.instancePath === path && error.keyword === keyword,
          ),
          `expected ${path} ${keyword}, got ${JSON.stringify(validate.errors)}`,
        );
      });
    }
  });
}

const invalid = [
  {
    name: "approval request missing staged digests",
    definition: "approval-request",
    message: (({ staged, ...rest }) => rest)(clone(approvalRequest)),
    path: "",
    keyword: "required",
  },
  {
    name: "approval request with uppercase commit SHA",
    definition: "approval-request",
    message: { ...clone(approvalRequest), commit: "A".repeat(40) },
    path: "/commit",
    keyword: "pattern",
  },
  {
    name: "approval request with uppercase staged digest",
    definition: "approval-request",
    message: (() => {
      const m = clone(approvalRequest);
      m.staged.targets.npm.files[0].sha256 = "E".repeat(64);
      return m;
    })(),
    path: "/staged/targets/npm/files/0/sha256",
    keyword: "pattern",
  },
  {
    name: "promote dispatch inputs with undeclared extra input",
    definition: "promote-dispatch-inputs",
    message: { ...clone(promoteInputs), extra: "nope" },
    path: "",
    keyword: "additionalProperties",
  },
  {
    name: "abandon dispatch inputs with undeclared extra input",
    definition: "abandon-dispatch-inputs",
    message: { ...clone(abandonInputs), step: "abandon" },
    path: "",
    keyword: "additionalProperties",
  },
  {
    name: "refusal with unknown error code",
    definition: "refusal",
    message: { error: "teapot", detail: "unknown" },
    path: "/error",
    keyword: "enum",
  },
  {
    name: "plan-data carrying release units",
    definition: "plan-data",
    message: clone(approvalRequest.plan),
    path: "/units",
    keyword: "false schema",
  },
  {
    name: "plan with action major-tag target missing tag",
    definition: "plan",
    message: (() => {
      const plan = clone(approvalRequest.plan);
      plan.targets.action = {
        kind: "github-action-major-tag",
        release_unit: "truename",
        follows: [],
        consumer_path: {},
      };
      return plan;
    })(),
    path: "/targets/action/consumer_path",
    keyword: "required",
  },
  {
    name: "plan with ghcr target carrying ghcr.io prefix in image",
    definition: "plan",
    message: (() => {
      const plan = clone(approvalRequest.plan);
      plan.targets.ghcr = {
        kind: "ghcr",
        release_unit: "truename",
        follows: [],
        consumer_path: {
          registry: "ghcr.io",
          image: "ghcr.io/wyrd-company/truename",
        },
      };
      return plan;
    })(),
    path: "/targets/ghcr/consumer_path/image",
    keyword: "pattern",
  },
  {
    name: "plan with ghcr target carrying wrong registry",
    definition: "plan",
    message: (() => {
      const plan = clone(approvalRequest.plan);
      plan.targets.ghcr = {
        kind: "ghcr",
        release_unit: "truename",
        follows: [],
        consumer_path: {
          registry: "docker.io",
          image: "wyrd-company/truename",
        },
      };
      return plan;
    })(),
    path: "/targets/ghcr/consumer_path/registry",
    keyword: "const",
  },
  {
    name: "plan with devcontainer-feature target carrying wrong registry",
    definition: "plan",
    message: featurePlan({ registry: "docker.io" }),
    path: "/targets/devcontainer-feature/consumer_path/registry",
    keyword: "const",
  },
  {
    name: "plan with devcontainer-feature target carrying ghcr.io prefix in namespace",
    definition: "plan",
    message: featurePlan({ namespace: "ghcr.io/wyrd-company/features" }),
    path: "/targets/devcontainer-feature/consumer_path/namespace",
    keyword: "pattern",
  },
  {
    name: "plan with devcontainer-feature target with a namespace of one name",
    definition: "plan",
    message: featurePlan({ namespace: "features" }),
    path: "/targets/devcontainer-feature/consumer_path/namespace",
    keyword: "pattern",
  },
  {
    name: "plan with devcontainer-feature target with a path in its feature ID",
    definition: "plan",
    message: featurePlan({ feature_id: "features/truename" }),
    path: "/targets/devcontainer-feature/consumer_path/feature_id",
    keyword: "pattern",
  },
  {
    name: "plan with devcontainer-feature target with no feature ID",
    definition: "plan",
    message: featurePlan({ feature_id: undefined }),
    path: "/targets/devcontainer-feature/consumer_path",
    keyword: "required",
  },
  {
    name: "plan with linux-packages target with neither repository",
    definition: "plan",
    message: JSON.parse(
      JSON.stringify(linuxPlan({ apt: undefined, rpm: undefined })),
    ),
    path: "/targets/linux-packages/consumer_path",
    keyword: "anyOf",
  },
  {
    name: "plan with linux-packages target with an unknown architecture",
    definition: "plan",
    message: linuxPlan({ architectures: ["x86_64"] }),
    path: "/targets/linux-packages/consumer_path/architectures/0",
    keyword: "enum",
  },
  {
    name: "plan with linux-packages target with a package given twice",
    definition: "plan",
    message: linuxPlan({ packages: ["truename", "truename"] }),
    path: "/targets/linux-packages/consumer_path/packages",
    keyword: "uniqueItems",
  },
  {
    name: "plan with linux-packages target with an APT repository without its key",
    definition: "plan",
    message: linuxPlan({
      apt: {
        url: "https://packages.example.com/apt",
        suite: "stable",
        component: "main",
      },
    }),
    path: "/targets/linux-packages/consumer_path/apt",
    keyword: "required",
  },
  {
    name: "plan with pypi target carrying arbitrary registry URL",
    definition: "plan",
    message: pypiPlan({ registry: "https://example.com" }),
    path: "/targets/pypi/consumer_path/registry",
    keyword: "enum",
  },
  {
    name: "plan with pypi target carrying invalid PEP 508 distribution name",
    definition: "plan",
    message: pypiPlan({ packages: ["-invalid"] }),
    path: "/targets/pypi/consumer_path/packages/0",
    keyword: "pattern",
  },
  {
    name: "plan with pypi target carrying duplicate package names",
    definition: "plan",
    message: pypiPlan({ packages: ["sample-sdk", "sample-sdk"] }),
    path: "/targets/pypi/consumer_path/packages",
    keyword: "uniqueItems",
  },
  {
    name: "plan with nuget target carrying arbitrary registry URL",
    definition: "plan",
    message: nugetPlan({ registry: "https://example.com/v3/index.json" }),
    path: "/targets/nuget/consumer_path/registry",
    keyword: "const",
  },
  {
    name: "plan with nuget target carrying consecutive dots in package ID",
    definition: "plan",
    message: nugetPlan({ packages: ["Sample..Sdk"] }),
    path: "/targets/nuget/consumer_path/packages/0",
    keyword: "pattern",
  },
  {
    name: "plan with nuget target carrying trailing hyphen in package ID",
    definition: "plan",
    message: nugetPlan({ packages: ["Sample-"] }),
    path: "/targets/nuget/consumer_path/packages/0",
    keyword: "pattern",
  },
  {
    name: "plan with nuget target carrying leading dot in package ID",
    definition: "plan",
    message: nugetPlan({ packages: [".Sample"] }),
    path: "/targets/nuget/consumer_path/packages/0",
    keyword: "pattern",
  },
  {
    name: "plan with nuget target carrying overlong package ID",
    definition: "plan",
    message: nugetPlan({ packages: ["A".repeat(101)] }),
    path: "/targets/nuget/consumer_path/packages/0",
    keyword: "maxLength",
  },
  {
    name: "plan with nuget target carrying duplicate package IDs",
    definition: "plan",
    message: nugetPlan({ packages: ["Sample.Sdk", "Sample.Sdk"] }),
    path: "/targets/nuget/consumer_path/packages",
    keyword: "uniqueItems",
  },
  {
    name: "plan with scoop target carrying non-json manifest path",
    definition: "plan",
    message: scoopPlan({ path: "bucket/truename.rb" }),
    path: "/targets/scoop/consumer_path/path",
    keyword: "pattern",
  },
  {
    name: "plan with scoop target carrying parent traversal in manifest path",
    definition: "plan",
    message: scoopPlan({ path: "../truename.json" }),
    path: "/targets/scoop/consumer_path/path",
    keyword: "pattern",
  },
  {
    name: "plan with winget target carrying single-segment package_identifier",
    definition: "plan",
    message: wingetPlan({ package_identifier: "SingleSegment" }),
    path: "/targets/winget/consumer_path/package_identifier",
    keyword: "pattern",
  },
  {
    name: "plan with chocolatey target carrying arbitrary registry URL",
    definition: "plan",
    message: chocolateyPlan({ registry: "https://example.com/api/v2/" }),
    path: "/targets/chocolatey/consumer_path/registry",
    keyword: "const",
  },
  {
    name: "plan with chocolatey target carrying invalid package ID",
    definition: "plan",
    message: chocolateyPlan({ packages: ["Bad..Pkg"] }),
    path: "/targets/chocolatey/consumer_path/packages/0",
    keyword: "pattern",
  },
  {
    name: "abandon request with colon in tag",
    definition: "abandon-request",
    message: {
      release: "release:0.6.0",
      commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    },
    path: "/release",
    keyword: "pattern",
  },
  {
    name: "abandon request missing resolved commit SHA",
    definition: "abandon-request",
    message: { release: "0.6.0" },
    path: "",
    keyword: "required",
  },
  {
    name: "abandon request with non-hex commit SHA",
    definition: "abandon-request",
    message: { release: "0.6.0", commit: "not-a-sha" },
    path: "/commit",
    keyword: "pattern",
  },
  {
    name: "approval request with non-https draft release URL",
    definition: "approval-request",
    message: {
      ...clone(approvalRequest),
      draft_release_url: "http://github.com/wyrd-company/truename/releases/1",
    },
    path: "/draft_release_url",
    keyword: "pattern",
  },
  {
    name: "approval request with empty release notes",
    definition: "approval-request",
    message: {
      ...clone(approvalRequest),
      release_notes: "",
    },
    path: "/release_notes",
    keyword: "minLength",
  },
  {
    name: "approval request with overlong release notes",
    definition: "approval-request",
    message: {
      ...clone(approvalRequest),
      release_notes: "a".repeat(16385),
    },
    path: "/release_notes",
    keyword: "maxLength",
  },
];

test("approval request accepts optional draft_release_url and release_notes", () => {
  const validate = validator("approval-request");
  assert.equal(
    validate({
      ...clone(approvalRequest),
      draft_release_url:
        "https://github.com/wyrd-company/truename/releases/tag/untagged-abc123",
      release_notes: "### Added\n\n- Production approval notifications.",
    }),
    true,
    ajv.errorsText(validate.errors),
  );
});

test("v1, v2, and v3 schemas remain immutable and reject newer targets while v4 accepts all v1-v4 examples", () => {
  assert.equal(
    v1Schema.$id,
    "https://intentional.foo/schemas/release-approval/1",
  );
  assert.equal(
    v2Schema.$id,
    "https://intentional.foo/schemas/release-approval/2",
  );
  assert.equal(
    v3Schema.$id,
    "https://intentional.foo/schemas/release-approval/3",
  );
  assert.equal(
    schema.$id,
    "https://intentional.foo/schemas/release-approval/4",
  );
  const v1Ajv = new Ajv2020({ allErrors: true, strictTypes: false });
  v1Ajv.addSchema(v1Schema);
  const v2Ajv = new Ajv2020({ allErrors: true, strictTypes: false });
  v2Ajv.addSchema(v2Schema);
  const v3Ajv = new Ajv2020({ allErrors: true, strictTypes: false });
  v3Ajv.addSchema(v3Schema);
  const v1PlanData = v1Ajv.getSchema(`${v1Schema.$id}#/$defs/plan-data`);
  const v2PlanData = v2Ajv.getSchema(`${v2Schema.$id}#/$defs/plan-data`);
  const v3PlanData = v3Ajv.getSchema(`${v3Schema.$id}#/$defs/plan-data`);
  const v4PlanData = validator("plan-data");
  for (const example of v1Schema.$defs["plan-data"].examples ?? []) {
    assert.equal(v1PlanData(example), true, "v1 accepts its own example");
    assert.equal(v2PlanData(example), true, "v2 accepts v1 example");
    assert.equal(v3PlanData(example), true, "v3 accepts v1 example");
    assert.equal(v4PlanData(example), true, "v4 accepts v1 example");
  }
  for (const example of v2Schema.$defs["plan-data"].examples ?? []) {
    assert.equal(v2PlanData(example), true, "v2 accepts its own example");
    assert.equal(v3PlanData(example), true, "v3 accepts v2 example");
    assert.equal(v4PlanData(example), true, "v4 accepts v2 example");
  }
  for (const example of v3Schema.$defs["plan-data"].examples ?? []) {
    assert.equal(v3PlanData(example), true, "v3 accepts its own example");
    assert.equal(v4PlanData(example), true, "v4 accepts v3 example");
  }
  const pagesPlan = examples("plan-data").find(
    (entry) => entry.deploy?.kind === "github-pages",
  );
  assert.ok(pagesPlan, "v4 carries a github-pages plan-data example");
  assert.equal(
    v1PlanData(pagesPlan),
    false,
    "immutable v1 rejects github-pages",
  );
  assert.equal(v2PlanData(pagesPlan), true, "v2 accepts github-pages");
  assert.equal(v3PlanData(pagesPlan), true, "v3 accepts github-pages");
  assert.equal(v4PlanData(pagesPlan), true, "v4 accepts github-pages");

  for (const kind of ["pypi", "nuget"]) {
    const targetPlan = examples("plan-data").find(
      (entry) => entry.targets?.[kind]?.kind === kind,
    );
    assert.ok(targetPlan, `v4 carries a ${kind} plan-data example`);
    assert.equal(v1PlanData(targetPlan), false, `immutable v1 rejects ${kind}`);
    assert.equal(v2PlanData(targetPlan), false, `immutable v2 rejects ${kind}`);
    assert.equal(v3PlanData(targetPlan), true, `v3 accepts ${kind}`);
    assert.equal(v4PlanData(targetPlan), true, `v4 accepts ${kind}`);
  }

  for (const kind of ["scoop", "winget", "chocolatey"]) {
    const targetPlan = examples("plan-data").find(
      (entry) => entry.targets?.[kind]?.kind === kind,
    );
    assert.ok(targetPlan, `v4 carries a ${kind} plan-data example`);
    assert.equal(v1PlanData(targetPlan), false, `immutable v1 rejects ${kind}`);
    assert.equal(v2PlanData(targetPlan), false, `immutable v2 rejects ${kind}`);
    assert.equal(v3PlanData(targetPlan), false, `immutable v3 rejects ${kind}`);
    assert.equal(v4PlanData(targetPlan), true, `v4 accepts ${kind}`);
  }
});

describe("release approval schema refuses", () => {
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
