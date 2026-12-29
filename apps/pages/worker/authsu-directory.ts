/** authsu organization membership evidence, reported in the sign-in ID token. */
import { authsuIsOrgAdmin, authsuPrincipalNamespace } from "./authsu-config.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type OrganizationDirectoryAdapter =
  import("./organization-directory.ts").OrganizationDirectoryAdapter;

/** The token carries only the id, which a person wouldn't recognise. */
export const AUTHSU_ORGANIZATION_NAME = "Your organization";
/** The claim authsu puts the account's organization id in. */
export const AUTHSU_ORGANIZATION_CLAIM = "oid";
/** Evidence lasts at most eight hours; a lease also ends with its identity. */
export const AUTHSU_MEMBERSHIP_SECONDS = 8 * 60 * 60;

const MAX_ORGANIZATION_ID_LENGTH = 128;

/** The organization id in verified claims or a stored copy, if usable. */
export function authsuOrganizationId(
  claims: { extensionClaims?: Record<string, unknown>; [key: string]: unknown } | null | undefined,
): string | undefined {
  const value =
    claims?.extensionClaims?.[AUTHSU_ORGANIZATION_CLAIM] ?? claims?.[AUTHSU_ORGANIZATION_CLAIM];
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id && id.length <= MAX_ORGANIZATION_ID_LENGTH ? id : undefined;
}

/** Reads the organization id and role flags authsu-signin.ts copied from the session. */
export function authsuDirectory(env: PagesEnv): Readonly<OrganizationDirectoryAdapter> {
  return Object.freeze({
    provider: "authsu",
    namespace: authsuPrincipalNamespace(env),
    evidenceSeconds: AUTHSU_MEMBERSHIP_SECONDS,
    memberships(account) {
      const record =
        account && typeof account === "object"
          ? (account as { organizationId?: unknown; isOrgAdmin?: unknown; roles?: unknown })
          : null;
      const id = authsuOrganizationId({ [AUTHSU_ORGANIZATION_CLAIM]: record?.organizationId });
      const isOrgAdmin =
        typeof record?.isOrgAdmin === "boolean"
          ? record.isOrgAdmin
          : authsuIsOrgAdmin({ roles: record?.roles });
      return {
        organizations: id
          ? [
              {
                id,
                name: AUTHSU_ORGANIZATION_NAME,
                ...(isOrgAdmin ? { role: "admin" as const } : {}),
              },
            ]
          : [],
      };
    },
  });
}
