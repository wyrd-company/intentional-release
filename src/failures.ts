export class DependencyFailure extends Error {}

export function logDependencyFailure(
  message: string,
  step: string,
  error: unknown,
): void {
  // Dependency errors can contain request or response data. Only messages
  // constructed by our code from fixed text and HTTP statuses are logged.
  const cause =
    error instanceof DependencyFailure
      ? error.message
      : error instanceof TypeError
        ? "Unexpected TypeError"
        : error instanceof SyntaxError
          ? "Unexpected SyntaxError"
          : error instanceof Error
            ? "Unexpected Error"
            : "Unexpected rejection";
  console.error(message, { step, cause });
}
