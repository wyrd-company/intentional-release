/**
 * Parses `ALLOWED_GITHUB_ACCOUNT_IDS`, a comma-separated list of positive
 * numeric GitHub account IDs. Fails closed (empty set) when unset, empty, or
 * malformed.
 */
export function parseAllowedAccountIds(raw: unknown): ReadonlySet<number> {
  if (typeof raw !== "string") return new Set();
  const trimmed = raw.trim();
  if (!trimmed) return new Set();

  const ids = new Set<number>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!/^[1-9][0-9]*$/.test(token)) return new Set();
    const id = Number(token);
    if (!Number.isSafeInteger(id) || ids.has(id)) return new Set();
    ids.add(id);
  }
  return ids;
}

export function isAccountAllowed(raw: unknown, accountId: number): boolean {
  return parseAllowedAccountIds(raw).has(accountId);
}

export function accountNotAllowedDetail(accountId: number): string {
  return `This Intentional Release service does not serve GitHub account ${accountId}.`;
}
