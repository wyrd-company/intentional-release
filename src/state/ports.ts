// The ports the release saga uses in the Worker. GitHub (task 10), publish
// checks (task 12) and the release index (task 9) are not built yet; until
// they are, each stand-in below holds the release rather than act on a guess.

import type {
  GitHub,
  PublishTargets,
  ReleaseIndex,
  SagaPorts,
} from "../saga/ports.ts";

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

/** Sees no target serving the release, so publish verification waits. */
const pendingPublishTargets: PublishTargets = {
  async check() {
    return { state: "not-serving", detail: "publish checks are not built yet" };
  },
};

/** Keeps `release-order` waiting, so nothing reaches production or a registry. */
const pendingReleaseIndex: ReleaseIndex = {
  async releaseChanged() {},
  async recordReleaseCheck() {},
  async releaseOrder() {
    return { state: "waiting" };
  },
};

export const sagaPorts = (): SagaPorts => ({
  github: pendingGitHub,
  publishTargets: pendingPublishTargets,
  releaseIndex: pendingReleaseIndex,
  now: () => new Date(),
});
