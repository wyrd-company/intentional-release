import { DependencyFailure } from "../failures.ts";
import type { ReleaseStatus } from "../saga/status.ts";
import type { GitHubSagaRepository } from "./app.ts";
import { hasNextPage, positiveInteger, requireOk } from "./responses.ts";

const name = "Intentional Release";
const actions = {
  retry: {
    identifier: "retry",
    label: "Retry",
    description: "Retry failed release steps",
  },
  abandon: {
    identifier: "abandon",
    label: "Abandon",
    description: "Abandon this release",
  },
};

/** List tags requires Metadata read and returns the commit even for annotated tags. */
async function readTaggedCommit(
  repository: GitHubSagaRepository,
  tag: string,
): Promise<string> {
  for (let page = 1; ; page++) {
    const response = await repository.request(
      `/tags?per_page=100&page=${page}`,
    );
    requireOk(response, "repository tags");
    const tags =
      await response.json<{ name: string; commit?: { sha?: string } }[]>();
    const match = tags.find((entry) => entry.name === tag);
    const sha = match?.commit?.sha;
    if (typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)) return sha;
    if (match || !hasNextPage(response)) break;
  }
  throw new DependencyFailure("GitHub returned no commit for the release tag");
}

// Repository data appears inside list items, where Markdown would otherwise
// interpret it as formatting, links or mentions.
const markdown = (text: string) =>
  text
    .replace(/[\r\n]+/g, " ")
    .replace(/[\p{P}<>=]/gu, (character) => `&#${character.codePointAt(0)};`);

function output(fullName: string, status: ReleaseStatus) {
  const repoUrl = `https://github.com/${fullName.split("/").map(encodeURIComponent).join("/")}`;
  const steps = status.steps.map(({ step, state, cause, runId }) => {
    const run = runId
      ? ` · [Workflow run ${runId}](${repoUrl}/actions/runs/${runId})`
      : "";
    return `- ${markdown(step)} · ${state}${cause ? ` · ${markdown(cause)}` : ""}${run}`;
  });
  const gates = status.gates.map(({ gate, target, state, cause, waitsFor }) => {
    const label = target ? `${gate} (${target})` : gate;
    const waiting =
      waitsFor && state === "waiting"
        ? ` · Waiting for ${markdown(waitsFor)}`
        : "";
    return `- ${markdown(label)} · ${state}${cause ? ` · ${markdown(cause)}` : ""}${waiting}`;
  });
  const summary = [
    status.conclusion === "failure"
      ? `Release ${markdown(status.tag)} needs attention.`
      : `Release ${markdown(status.tag)} is ${status.state === "open" ? "in progress" : status.state}.`,
    status.endedBy && `Ended by ${markdown(status.endedBy)}.`,
    status.supersededBy && `Superseded by ${markdown(status.supersededBy)}.`,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    title: name,
    summary,
    text: ["### Steps", ...steps, "", "### Gates", ...gates].join("\n"),
  };
}

export async function publishReleaseCheck(
  repository: GitHubSagaRepository,
  status: ReleaseStatus,
  checkRunId?: number,
): Promise<{ checkRunId: number }> {
  const progress = status.conclusion === "in_progress";
  const body = {
    status: progress ? "in_progress" : "completed",
    ...(progress ? {} : { conclusion: status.conclusion }),
    output: output(repository.fullName, status),
    actions: status.actions.map((action) => actions[action]),
  };
  const response =
    checkRunId === undefined
      ? await repository.request("/check-runs", {
          method: "POST",
          body: {
            ...body,
            name,
            head_sha: await readTaggedCommit(repository, status.tag),
          },
        })
      : await repository.request(`/check-runs/${checkRunId}`, {
          method: "PATCH",
          body,
        });
  requireOk(response, "release check");
  const check = await response.json<{ id?: number }>();
  if (
    !positiveInteger(check?.id) ||
    (checkRunId !== undefined && check.id !== checkRunId)
  )
    throw new DependencyFailure("GitHub returned no matching release check ID");
  return { checkRunId: check.id };
}
