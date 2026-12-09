import {
  isDispatchCheck,
  isVerificationRequest,
} from "../../.wrangler/release-message-validators.cjs";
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

/** The untrusted identifiers in a v2 dispatch verification query. */
interface DispatchCheck extends VerificationRequest {
  repository_id: number;
  run_id: number;
  run_attempt: number;
  workflow: string;
}

export async function readDispatchCheck(
  request: Request,
): Promise<DispatchCheck | undefined> {
  const body = await readJson(request, 4 * 1024);
  return isDispatchCheck(body) ? (body as DispatchCheck) : undefined;
}
