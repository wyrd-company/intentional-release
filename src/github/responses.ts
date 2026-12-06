import { DependencyFailure } from "../failures.ts";

export function requireOk(response: Response, operation: string): void {
  if (!response.ok)
    throw new DependencyFailure(
      `GitHub ${operation} returned HTTP ${response.status}`,
    );
}

export function hasNextPage(response: Response): boolean {
  return /;\s*rel="next"/.test(response.headers.get("link") ?? "");
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
