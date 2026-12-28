import {
  isAbandonDispatchInputs,
  isAbandonRequest,
  isApprovalRequest,
  isPromoteDispatchInputs,
} from "../.wrangler/release-approval-validators.cjs";
import type {
  AbandonRequest,
  ApprovalRequest,
  LinuxPackagesPath,
  Plan,
  PromoteDispatchInputs,
  StagedFiles,
} from "./types.ts";

export const MAX_APPROVAL_REQUEST_BYTES = 64 * 1024;
export const MAX_ABANDON_REQUEST_BYTES = 4 * 1024;
export const MAX_WORKFLOW_DISPATCH_INPUTS_CHARS = 65_535;

/**
 * Serializes JSON deterministically by sorting object keys while preserving
 * array order, so idempotent approval replays compare cleanly.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Parses a UTF-8 JSON body with `Content-Type: application/json`.
 */
export function parseJsonBody(
  request: Request,
  bytes: ArrayBuffer,
): unknown | undefined {
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim();
  if (mediaType?.toLowerCase() !== "application/json") {
    return undefined;
  }

  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normalizePep503(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

function validatePlanCrossFields(
  release: string,
  plan: Plan,
  staged: StagedFiles,
): string | undefined {
  const { units, targets, hooks, workflows } = plan;
  const unitIds = new Set(units.map(({ id }) => id));
  if (unitIds.size !== units.length) {
    return "Release plan contains duplicate release unit IDs.";
  }
  if (units[0].tag !== release) {
    return "Release tag must match the first release unit's tag.";
  }

  const targetNames = Object.keys(targets);
  const steps = new Set<string>(["built"]);
  const dependants = new Map(targetNames.map((name) => [name, [] as string[]]));
  const pending = new Map<string, number>();
  const ready: string[] = [];

  for (const [name, target] of Object.entries(targets)) {
    steps.add(`smoked:${name}`);
    steps.add(`published:${name}`);
    if (!unitIds.has(target.release_unit)) {
      return `Target ${name} references unknown release unit ${target.release_unit}.`;
    }
    if (target.kind === "github-action-major-tag") {
      const unit = units.find(({ id }) => id === target.release_unit);
      if (!unit) {
        return `Target ${name} references unknown release unit ${target.release_unit}.`;
      }
      const [core] = unit.version.split("+");
      const major = Number(core.split(".")[0]);
      const position = unit.tag.lastIndexOf(unit.version);
      if (
        core.includes("-") ||
        !Number.isInteger(major) ||
        major < 1 ||
        position < 0 ||
        target.consumer_path.tag !==
          unit.tag.slice(0, position) + unit.version.split(".")[0]
      ) {
        return `Target ${name} has an invalid GitHub Action major tag for ${unit.tag}.`;
      }
    }
    if (target.kind === "pypi") {
      const packages = target.consumer_path.packages as string[];
      const seen = new Set<string>();
      for (const pkg of packages) {
        const normalized = normalizePep503(pkg);
        if (seen.has(normalized)) {
          return `Target ${name} lists duplicate PyPI packages after PEP 503 normalization.`;
        }
        seen.add(normalized);
      }
      if (workflows[`published:${name}`] !== "publish-pypi.yml") {
        return `Publish step published:${name} must use publish-pypi.yml.`;
      }
    }
    if (target.kind === "nuget") {
      const packages = target.consumer_path.packages as string[];
      const seen = new Set<string>();
      for (const pkg of packages) {
        const normalized = pkg.toLowerCase();
        if (seen.has(normalized)) {
          return `Target ${name} lists duplicate NuGet package IDs.`;
        }
        seen.add(normalized);
      }
      if (workflows[`published:${name}`] !== "publish-nuget.yml") {
        return `Publish step published:${name} must use publish-nuget.yml.`;
      }
    }
    if (
      target.kind === "scoop" ||
      target.kind === "winget" ||
      target.kind === "chocolatey"
    ) {
      const expectedWorkflow = `publish-${target.kind}.yml`;
      if (workflows[`published:${name}`] !== expectedWorkflow) {
        return `Publish step published:${name} must use ${expectedWorkflow}.`;
      }
      const unit = units.find(({ id }) => id === target.release_unit);
      if (!unit) {
        return `Target ${name} references unknown release unit ${target.release_unit}.`;
      }
      const [core] = unit.version.split("+");
      if (core.includes("-")) {
        return `Target ${name} (${target.kind}) cannot publish prerelease version ${unit.version}.`;
      }
      if (
        !target.follows.some(
          (followed) =>
            Object.hasOwn(targets, followed) &&
            targets[followed].kind === "github-release" &&
            targets[followed].release_unit === target.release_unit,
        )
      ) {
        return `Target ${name} must follow the GitHub Release of its release unit.`;
      }
      if (target.kind === "chocolatey") {
        const packages = target.consumer_path.packages as string[];
        const seen = new Set<string>();
        for (const pkg of packages) {
          const normalized = pkg.toLowerCase();
          if (seen.has(normalized)) {
            return `Target ${name} lists duplicate Chocolatey package IDs.`;
          }
          seen.add(normalized);
        }
      }
    }
    // The packages are files of the GitHub Release, submitted once it is public.
    if (
      target.kind === "linux-packages" &&
      !target.follows.some(
        (followed) =>
          Object.hasOwn(targets, followed) &&
          targets[followed].kind === "github-release" &&
          targets[followed].release_unit === target.release_unit,
      )
    ) {
      return `Target ${name} must follow the GitHub Release of its release unit.`;
    }
    pending.set(name, target.follows.length);
    if (target.follows.length === 0) {
      ready.push(name);
    }
    for (const predecessor of target.follows) {
      const list = dependants.get(predecessor);
      if (!list) {
        return `Target ${name} follows unknown target ${predecessor}.`;
      }
      list.push(name);
    }
  }

  for (let index = 0; index < ready.length; index += 1) {
    for (const name of dependants.get(ready[index]) ?? []) {
      const remaining = (pending.get(name) ?? 0) - 1;
      pending.set(name, remaining);
      if (remaining === 0) {
        ready.push(name);
      }
    }
  }
  if (ready.length !== targetNames.length) {
    return "Release plan target dependencies contain a cycle.";
  }

  for (const [name, hook] of Object.entries(hooks ?? {})) {
    if (!unitIds.has(hook.release_unit)) {
      return `Hook ${name} references unknown release unit ${hook.release_unit}.`;
    }
    if (!hook.follows.every((followed) => dependants.has(followed))) {
      return `Hook ${name} follows an unknown publish target.`;
    }
    steps.add(`ran:${name}`);
  }

  if (plan.deploy) {
    const { deploy, environments } = plan;
    if (!unitIds.has(deploy.release_unit)) {
      return `Deploy target ${deploy.kind} references unknown release unit ${deploy.release_unit}.`;
    }
    if (Object.hasOwn(targets, deploy.kind)) {
      return `Publish target ${deploy.kind} shares the deploy target key.`;
    }
    let expectedArchives: Set<string>;
    if (deploy.kind === "github-pages") {
      if (environments.length !== 1 || environments[0] !== "github-pages") {
        return "GitHub Pages must deploy to the github-pages environment alone.";
      }
      if (workflows["deployed:github-pages"] !== "deploy-github-pages.yml") {
        return "Deployment step deployed:github-pages must use deploy-github-pages.yml.";
      }
      steps.add("deployed:github-pages");
      if (Object.hasOwn(workflows, "smoked:github-pages")) {
        if (workflows["smoked:github-pages"] !== "smoke.yml") {
          return "Smoke step smoked:github-pages must use smoke.yml.";
        }
        steps.add("smoked:github-pages");
      }
      expectedArchives = new Set(["github-pages.tar.gz"]);
    } else {
      if (environments.at(-1) !== "production") {
        return "Production must be the last deployment environment.";
      }
      for (const environment of environments) {
        const step = `deployed:${environment}`;
        if (workflows[step] !== "deploy-cloudflare-worker.yml") {
          return `Deployment step ${step} must use deploy-cloudflare-worker.yml.`;
        }
        steps.add(step);
      }
      expectedArchives = new Set(
        environments.map(
          (environment) => `${deploy.kind}-${environment}.tar.gz`,
        ),
      );
    }

    for (const { name } of staged.targets[deploy.kind]?.files ?? []) {
      if (!expectedArchives.delete(name)) {
        return `Unexpected or duplicate staged deploy archive ${name}.`;
      }
    }
    if (expectedArchives.size > 0) {
      return `Missing staged deploy archives: ${[...expectedArchives].join(", ")}.`;
    }
  }

  const plannedSteps = Object.keys(workflows).filter(
    (step) => step !== "announced",
  );
  if (
    plannedSteps.length !== steps.size ||
    !plannedSteps.every((step) => steps.has(step))
  ) {
    return "Release plan workflows do not match the planned targets and hooks.";
  }

  for (const stagedTarget of Object.keys(staged.targets)) {
    if (
      stagedTarget !== plan.deploy?.kind &&
      !Object.hasOwn(targets, stagedTarget)
    ) {
      return `Staged files reference unknown target ${stagedTarget}.`;
    }
  }

  return undefined;
}

function normalizeConsumerPath(
  kind: Plan["targets"][string]["kind"],
  consumerPath: Record<string, unknown>,
): Record<string, unknown> {
  if (
    kind === "npm" ||
    kind === "crates-io" ||
    kind === "pypi" ||
    kind === "nuget" ||
    kind === "chocolatey"
  ) {
    return {
      registry: consumerPath.registry,
      packages: [...(consumerPath.packages as string[])],
    };
  }
  if (kind === "homebrew" || kind === "scoop") {
    return {
      repository: consumerPath.repository,
      path: consumerPath.path,
    };
  }
  if (kind === "winget") {
    return {
      repository: consumerPath.repository,
      package_identifier: consumerPath.package_identifier,
    };
  }
  if (kind === "ghcr") {
    return {
      registry: consumerPath.registry,
      image: consumerPath.image,
    };
  }
  if (kind === "devcontainer-feature") {
    return {
      registry: consumerPath.registry,
      namespace: consumerPath.namespace,
      feature_id: consumerPath.feature_id,
    };
  }
  if (kind === "linux-packages") {
    const { packages, architectures, apt, rpm, aur } =
      consumerPath as unknown as LinuxPackagesPath;
    return {
      packages: [...packages],
      architectures: [...architectures],
      ...(apt && {
        apt: {
          url: apt.url,
          suite: apt.suite,
          component: apt.component,
          key: apt.key,
        },
      }),
      ...(rpm && { rpm: { repository_file: rpm.repository_file } }),
      ...(aur && { aur: { packages: [...aur.packages] } }),
    };
  }
  if (kind === "github-action-major-tag") {
    return { tag: consumerPath.tag };
  }
  return {};
}

function normalizePlan(plan: Plan): Plan {
  const targets: Plan["targets"] = {};
  for (const [name, target] of Object.entries(plan.targets)) {
    targets[name] = {
      kind: target.kind,
      release_unit: target.release_unit,
      follows: [...target.follows],
      consumer_path: normalizeConsumerPath(target.kind, target.consumer_path),
    };
  }

  let hooks: Plan["hooks"];
  if (plan.hooks !== undefined) {
    hooks = {};
    for (const [name, hook] of Object.entries(plan.hooks)) {
      hooks[name] = {
        release_unit: hook.release_unit,
        follows: [...hook.follows],
        ...(hook.tag_input !== undefined ? { tag_input: hook.tag_input } : {}),
      };
    }
  }

  const workflows: Plan["workflows"] = {};
  for (const [step, file] of Object.entries(plan.workflows)) {
    workflows[step] = file;
  }

  const common = {
    units: plan.units.map(({ id, version, tag }) => ({ id, version, tag })),
    targets,
    ...(hooks !== undefined ? { hooks } : {}),
    workflows,
  };
  if (!plan.deploy) return common;
  const { kind, release_unit } = plan.deploy;
  return {
    ...common,
    deploy: { kind, release_unit },
    environments: [...plan.environments],
  };
}

function normalizeStagedFiles(staged: StagedFiles): StagedFiles {
  const targets: StagedFiles["targets"] = {};
  for (const [name, entry] of Object.entries(staged.targets)) {
    targets[name] = {
      files: entry.files.map(({ name: fileName, sha256 }) => ({
        name: fileName,
        sha256,
      })),
    };
  }
  return { targets };
}

export interface ValidatedApprovalRequest {
  release: string;
  commit: string;
  planJson: string;
  stagedJson: string;
  draftReleaseUrl?: string;
  releaseNotes?: string;
}

export function isRepositoryReleaseUrl(fullName: string, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "github.com" ||
    parsed.username ||
    parsed.password
  ) {
    return false;
  }
  const expectedPrefix = `/${fullName.split("/").map(encodeURIComponent).join("/")}/releases/`;
  return (
    parsed.pathname.startsWith(expectedPrefix) &&
    parsed.pathname.length > expectedPrefix.length
  );
}

export function validateApprovalRequest(
  body: unknown,
  expectedSha: string,
):
  | { ok: true; value: ValidatedApprovalRequest }
  | { ok: false; detail: string } {
  if (!isApprovalRequest(body)) {
    return {
      ok: false,
      detail:
        "Expected a JSON approval request conforming to the v1 specification.",
    };
  }
  const approval = body as ApprovalRequest;
  if (approval.commit !== expectedSha) {
    return {
      ok: false,
      detail: "Approval request commit SHA must match the OIDC token sha.",
    };
  }
  const planError = validatePlanCrossFields(
    approval.release,
    approval.plan,
    approval.staged,
  );
  if (planError) {
    return { ok: false, detail: planError };
  }

  const planJson = canonicalJson(normalizePlan(approval.plan));
  const stagedJson = canonicalJson(normalizeStagedFiles(approval.staged));
  const inputs: PromoteDispatchInputs = {
    release: approval.release,
    plan: planJson,
    commit: approval.commit,
    staged: stagedJson,
  };
  if (!isPromoteDispatchInputs(inputs)) {
    return {
      ok: false,
      detail: "Assembled promote.yml dispatch inputs failed validation.",
    };
  }
  if (JSON.stringify(inputs).length > MAX_WORKFLOW_DISPATCH_INPUTS_CHARS) {
    return {
      ok: false,
      detail:
        "Assembled promote.yml dispatch inputs exceed GitHub's 65,535-character limit.",
    };
  }

  return {
    ok: true,
    value: {
      release: approval.release,
      commit: approval.commit,
      planJson,
      stagedJson,
      ...(approval.draft_release_url !== undefined
        ? { draftReleaseUrl: approval.draft_release_url }
        : {}),
      ...(approval.release_notes !== undefined
        ? { releaseNotes: approval.release_notes }
        : {}),
    },
  };
}

export function validateAbandonRequest(
  body: unknown,
): { ok: true; value: AbandonRequest } | { ok: false; detail: string } {
  if (!isAbandonRequest(body)) {
    return {
      ok: false,
      detail:
        "Expected a JSON abandon request conforming to the v1 specification.",
    };
  }
  const abandon = body as AbandonRequest;
  if (!isAbandonDispatchInputs({ release: abandon.release })) {
    return {
      ok: false,
      detail: "Assembled abandon.yml dispatch inputs failed validation.",
    };
  }
  return {
    ok: true,
    value: { release: abandon.release, commit: abandon.commit },
  };
}
