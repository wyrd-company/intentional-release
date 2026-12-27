import { DependencyFailure } from "../failures.ts";

export type Secret = string | { get(): Promise<string> };

export async function readSecret(secret: Secret | undefined): Promise<string> {
  const value = typeof secret === "string" ? secret : await secret?.get();
  if (!value) throw new DependencyFailure("Missing GitHub App configuration");
  return value;
}

export async function readOptionalSecret(
  secret: Secret | undefined,
): Promise<string | undefined> {
  if (secret === undefined) return undefined;
  const value = typeof secret === "string" ? secret : await secret.get();
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
