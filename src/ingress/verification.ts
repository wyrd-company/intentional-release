import { isVerificationRequest } from "../../.wrangler/release-message-validators.cjs";
import { readJson } from "./body.ts";

/** The body of `POST /v1/dispatch-verification`: what the run was started for. */
export interface VerificationRequest {
  release: string;
  step: string;
}

export async function readVerificationRequest(
  request: Request,
): Promise<VerificationRequest | undefined> {
  const body = await readJson(request);
  return isVerificationRequest(body)
    ? (body as VerificationRequest)
    : undefined;
}

/**
 * The workflow file a run's `workflow_ref` names, and the tag it names it at,
 * when it names one at a tag; undefined otherwise. GitHub writes
 * `workflow_ref` as `<owner>/<repository>/.github/workflows/<file>@<ref>`,
 * in the run's own repository, which the token's numeric IDs have already
 * matched to a registration, and the token's provenance check has held it to
 * that shape. A tag can hold `@`, as in `action@2.3.1`; a workflow's path
 * cannot.
 */
export function workflowAt(
  workflowRef: string,
): { workflow: string; tag: string } | undefined {
  const named =
    /^[^/@]+\/[^/@]+\/\.github\/workflows\/([^@]+)@refs\/tags\/(.+)$/.exec(
      workflowRef,
    );
  return named ? { workflow: named[1], tag: named[2] } : undefined;
}
