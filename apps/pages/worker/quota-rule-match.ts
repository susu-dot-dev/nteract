/**
 * Quota rule values and limits, shared by the Worker's resolver
 * (org-quota.ts) and the operator script (scripts/quota-rules.mjs), so a
 * rule the script writes is the rule the Worker matches.
 */
import { validateAccessPrincipal } from "./access.ts";

/** The largest limit any rule or default can set. Catalog scans that read
 * every entry stay bounded by it. */
export const MAX_PAGE_QUOTA = 10_000;
/** The most rules one snapshot reads. A larger table fails closed until it is
 * trimmed. */
export const QUOTA_RULE_LIMIT = 1000;
export const MAX_ORG_ID_LENGTH = 256;

export function normalizeOrgId(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ORG_ID_LENGTH ||
    value.trim() !== value ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    return null;
  }
  return value;
}

export function validPageLimit(value: unknown) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_PAGE_QUOTA
  );
}

/**
 * A rule's match value in the form the resolver compares, or null when it
 * can never match.
 */
export function normalizeRuleMatch(kind: string, value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (kind === "principal") {
    try {
      return validateAccessPrincipal(value);
    } catch {
      return null;
    }
  }
  return null;
}
