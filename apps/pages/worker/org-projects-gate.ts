/**
 * Feature gate for organization-hosted Projects backed by `OrgCatalog` Durable
 * Objects (`PAGES_ORG_PROJECTS`).
 *
 * Off by default: unset, empty, or explicit falsey values keep all Project and
 * Page creation on the legacy personal `Catalog` + `Space` Durable Objects.
 * Truthy values (`"true"`, `"1"`, `"on"`, `"yes"`, `"v1"`) enable org-hosted
 * Projects for all organizations. Any other value is parsed as a
 * comma-separated org-ID allowlist (normalized via `normalizeOrgId`) so
 * dogfooding can target specific organizations.
 */
import { normalizeOrgId } from "./quota-rule-match.ts";

const ENABLED = new Set(["true", "1", "on", "yes", "v1"]);
const DISABLED = new Set(["false", "0", "off", "no"]);

export function orgProjectsEnabled(
  env: { PAGES_ORG_PROJECTS?: string } | undefined,
  orgId?: string | null,
): boolean {
  const raw = env?.PAGES_ORG_PROJECTS;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (ENABLED.has(lower)) return true;
  if (DISABLED.has(lower)) return false;
  const target = normalizeOrgId(orgId);
  if (!target) return false;
  for (const part of trimmed.split(",")) {
    const allowed = normalizeOrgId(part.trim());
    if (allowed && allowed === target) return true;
  }
  return false;
}
