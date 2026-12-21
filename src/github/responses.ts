import { DependencyFailure } from "../failures.ts";

export function requireOk(response: Response, operation: string): void {
  if (!response.ok)
    throw new DependencyFailure(
      `GitHub ${operation} returned HTTP ${response.status}`,
    );
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
