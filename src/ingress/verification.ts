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
