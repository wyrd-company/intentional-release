import { DependencyFailure } from "../failures.ts";

export type Secret = string | { get(): Promise<string> };

export async function readSecret(secret: Secret | undefined): Promise<string> {
  const value = typeof secret === "string" ? secret : await secret?.get();
  if (!value) throw new DependencyFailure("Missing GitHub App configuration");
  return value;
}
