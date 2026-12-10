// The ports the release saga uses in the Worker. The release index is the
// repository's own Durable Object. GitHub calls use the App's registration.

import { createGitHubApp, type GitHubAppEnv } from "../github/app.ts";
import { createSagaGitHub } from "../github/saga.ts";
import type { ReleaseIndex, SagaPorts } from "../saga/ports.ts";
import { createPublishTargets } from "./publish-targets.ts";
import type { ReleaseIndex as ReleaseIndexObject } from "./release-index.ts";
import type { RepositoryRegistrations } from "./repository-registrations.ts";

export interface SagaEnv extends GitHubAppEnv {
  GITHUB_APP_ACTOR_ID?: string;
  RELEASE_INDEX: DurableObjectNamespace<ReleaseIndexObject>;
  REPOSITORY_REGISTRATIONS: DurableObjectNamespace<RepositoryRegistrations>;
}

/**
 * The release index of the release's repository: one Durable Object per
 * repository, named by its numeric ID, which the release id begins with.
 */
export const releaseIndexOf = (
  namespace: SagaEnv["RELEASE_INDEX"],
): ReleaseIndex => {
  const indexOf = (releaseId: string) =>
    namespace.getByName(releaseId.slice(0, releaseId.indexOf("/")));
  return {
    async releaseChanged(summary) {
      await indexOf(summary.releaseId).releaseChanged(summary);
    },
    async recordReleaseCheck(releaseId, checkRunId) {
      await indexOf(releaseId).recordReleaseCheck(releaseId, checkRunId);
    },
    async releaseOrder(releaseId) {
      return indexOf(releaseId).releaseOrder(releaseId);
    },
  };
};

export const sagaPorts = (env: SagaEnv): SagaPorts => {
  const app = createGitHubApp(env);
  const getRegistration = async (repositoryId: number) =>
    env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
      repositoryId,
    );
  return {
    github: createSagaGitHub(
      app,
      getRegistration,
      Number(env.GITHUB_APP_ACTOR_ID),
    ),
    publishTargets: createPublishTargets(async (repositoryId, signal) => {
      const registration = await getRegistration(repositoryId);
      if (registration) return app.getPublishRepository(registration, signal);
    }),
    releaseIndex: releaseIndexOf(env.RELEASE_INDEX),
    now: () => new Date(),
  };
};
