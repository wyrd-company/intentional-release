export class IngressFailure extends Error {}

export function logIngressFailure(step: string, error: unknown): void {
  // Dependency errors can contain request or response data. Only messages
  // constructed by ingress from fixed text and HTTP statuses are logged.
  const cause =
    error instanceof IngressFailure
      ? error.message
      : error instanceof TypeError
        ? "Unexpected TypeError"
        : error instanceof SyntaxError
          ? "Unexpected SyntaxError"
          : error instanceof Error
            ? "Unexpected Error"
            : "Unexpected rejection";
  console.error("Workflow ingress failed", { step, cause });
}
