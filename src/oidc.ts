import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import { isWorkflowProvenance } from "../.wrangler/release-approval-validators.cjs";
import { DependencyFailure } from "./failures.ts";
import type { WorkflowProvenance } from "./types.ts";

const issuer = "https://token.actions.githubusercontent.com";
const audience = "https://release.intentional.foo";

export interface WorkflowIdentity {
  repositoryId: number;
  repositoryOwnerId: number;
  buildRunId: number;
  provenance: WorkflowProvenance;
}

export function numericId(claim: unknown): number | undefined {
  if (typeof claim !== "string" || !/^[1-9][0-9]*$/.test(claim)) {
    return undefined;
  }
  const id = Number(claim);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function createOidcVerifier(fetchGitHub: typeof fetch) {
  const jwks = createRemoteJWKSet(new URL("/.well-known/jwks", issuer), {
    cooldownDuration: 5000,
    [customFetch]: async (url, options) => {
      const response = await fetchGitHub(url, options);
      if (response.status !== 200) {
        throw new DependencyFailure(
          `GitHub signing keys returned HTTP ${response.status}`,
        );
      }
      return response;
    },
  });

  return async (
    authorization: string | null,
  ): Promise<WorkflowIdentity | undefined> => {
    const token = /^Bearer +([^\s]+)$/i.exec(authorization ?? "")?.[1];
    if (!token) {
      return undefined;
    }

    try {
      const { payload } = await jwtVerify(
        token,
        (header, jws) => {
          if (typeof header.kid !== "string" || !header.kid) {
            throw new errors.JWSInvalid("Missing GitHub signing key ID");
          }
          return jwks(header, jws);
        },
        { algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp"] },
      );
      const repositoryId = numericId(payload.repository_id);
      const repositoryOwnerId = numericId(payload.repository_owner_id);
      const { workflow_ref, ref, sha, run_id, run_attempt, actor } = payload;
      const provenance = { workflow_ref, ref, sha, run_id, run_attempt, actor };
      const buildRunId = numericId(run_id);
      const runAttempt = numericId(run_attempt);
      if (
        !repositoryId ||
        !repositoryOwnerId ||
        !buildRunId ||
        !runAttempt ||
        !isWorkflowProvenance(provenance)
      ) {
        return undefined;
      }

      return {
        repositoryId,
        repositoryOwnerId,
        buildRunId,
        provenance: provenance as WorkflowProvenance,
      };
    } catch (error) {
      if (
        error instanceof errors.JWSInvalid ||
        error instanceof errors.JWTInvalid ||
        error instanceof errors.JWTClaimValidationFailed ||
        error instanceof errors.JWTExpired ||
        error instanceof errors.JOSEAlgNotAllowed ||
        error instanceof errors.JOSENotSupported ||
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWSSignatureVerificationFailed
      ) {
        return undefined;
      }
      throw error;
    }
  };
}
