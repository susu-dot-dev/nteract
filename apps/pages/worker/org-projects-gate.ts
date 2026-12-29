/**
 * Feature gate for organization-hosted Projects backed by `OrgCatalog` Durable
 * Objects (`PAGES_ORG_PROJECTS`).
 *
 * Off by default: unset or unrecognized values keep all Project and Page
 * creation on the legacy personal `Catalog` + `Space` Durable Objects. Only
 * explicit truthy values enable org-hosted Project creation.
 */
const ENABLED = new Set(["true", "1", "on", "yes"]);

export function orgProjectsEnabled(env: { PAGES_ORG_PROJECTS?: string } | undefined): boolean {
  const raw = env?.PAGES_ORG_PROJECTS;
  if (typeof raw !== "string") return false;
  return ENABLED.has(raw.trim().toLowerCase());
}
