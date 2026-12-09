// Dispatch verification: asks Intentional Release whether this run may do
// the step it was started for. The working job does the step's work only
// when the answer is run. On stop it writes the reason to the log, does no
// work and succeeds, with the output answer stop.

import {
  call,
  describeRefusal,
  FinalError,
  input,
  log,
  main,
  notice,
  serviceUrl,
  setOutput,
} from "../service.mjs";

await main(async () => {
  const service = serviceUrl(input("service", { required: true }));
  const release = input("release", { required: true });
  const step = input("step", { required: true });
  const repositoryId = Number(process.env.GITHUB_REPOSITORY_ID);
  const runId = Number(process.env.GITHUB_RUN_ID);
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  const workflow = /^[^/@]+\/[^/@]+\/\.github\/workflows\/([^@]+)@/.exec(
    process.env.GITHUB_WORKFLOW_REF ?? "",
  )?.[1];
  if (
    !Number.isSafeInteger(repositoryId) ||
    repositoryId < 1 ||
    !Number.isSafeInteger(runId) ||
    runId < 1 ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !workflow
  ) {
    throw new FinalError(
      "GitHub Actions did not supply the repository, workflow, run and attempt identifiers.",
    );
  }
  const answer = await call({
    service,
    path: "/v2/dispatch-verification",
    body: {
      repository_id: repositoryId,
      workflow,
      run_id: runId,
      run_attempt: attempt,
      release,
      step,
    },
    authenticated: false,
    deadline: Date.now() + 10 * 60_000,
  });
  const { status, body } = answer;
  if (status === 200 && body?.answer === "run") {
    log(`Intentional Release lets this run do ${step} for ${release}.`);
    setOutput("answer", "run");
    return;
  }
  if (status === 200 && body?.answer === "stop") {
    notice(
      `Stopped before ${step} for ${release}. See the Intentional Release check. If the step failed, use Retry there.`,
    );
    setOutput("answer", "stop");
    return;
  }
  if (status === 200) {
    throw new FinalError(
      `Intentional Release answered dispatch verification with no answer this action knows: ${JSON.stringify(body)}`,
    );
  }
  throw new FinalError(
    `Intentional Release refused dispatch verification for ${step} of ${release}: ${describeRefusal(answer)}`,
  );
});
