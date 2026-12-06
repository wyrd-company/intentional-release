// The ports the release saga uses in the Worker. The release index records
// each release's check run, which the webhook Worker reads to find the
// release a pressed button belongs to. GitHub (task 10) and the rest of
// the release index (task 9) are not built yet.

import { createGitHubApp, type GitHubAppEnv } from "../github/app.ts";
import type { GitHub, ReleaseIndex, SagaPorts } from "../saga/ports.ts";
import { createPublishTargets } from "./publish-targets.ts";
import type { ReleaseIndex as ReleaseIndexObject } from "./release-index.ts";
import type { RepositoryRegistrations } from "./repository-registrations.ts";

export interface SagaEnv extends GitHubAppEnv {
  RELEASE_INDEX: DurableObjectNamespace<ReleaseIndexObject>;
  REPOSITORY_REGISTRATIONS: DurableObjectNamespace<RepositoryRegistrations>;
}

const notYet = "the service cannot call GitHub yet";

/** Refuses every dispatch, so a release holds at its first step with the cause. */
const pendingGitHub: GitHub = {
  async dispatchWorkflow() {
    return { outcome: "refused", message: notYet };
  },
  async rerunFailedJobs() {
    return { outcome: "refused", message: notYet };
  },
  async readRun() {
    throw new Error(notYet);
  },
  async publishReleaseCheck() {
    throw new Error(notYet);
  },
};

/**
 * The release index of the release's repository, one Durable Object per
 * repository named by its numeric ID, which the release id begins with.
 * It records the release's current check run. Until task 9 builds the rest,
 * it learns nothing else and keeps `release-order` waiting, so nothing
 * reaches production or a registry.
 */
export const releaseIndexOf = (
  namespace: SagaEnv["RELEASE_INDEX"],
): ReleaseIndex => ({
  async releaseChanged() {},
  async recordReleaseCheck(releaseId, checkRunId) {
    const repositoryId = releaseId.slice(0, releaseId.indexOf("/"));
    await namespace
      .getByName(repositoryId)
      .recordReleaseCheck(releaseId, checkRunId);
  },
  async releaseOrder() {
    return { state: "waiting" };
  },
});

export const sagaPorts = (env: SagaEnv): SagaPorts => {
  const app = createGitHubApp(env);
  return {
    github: pendingGitHub,
    publishTargets: createPublishTargets(async (repositoryId, signal) => {
      const registration =
        await env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
          repositoryId,
        );
      if (registration) return app.getPublishRepository(registration, signal);
    }),
    releaseIndex: releaseIndexOf(env.RELEASE_INDEX),
    now: () => new Date(),
  };
};
