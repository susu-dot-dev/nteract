/** The identity provider this deployment signs people and agents in with (authsu). */

import type { PagesEnv } from "./types/pages.d.ts";
import type { AgentPolicyPresetId } from "./shared/agent-policy.ts";
import { IDENTITY_PROVIDER } from "./identity-provider-id.ts";

export { IDENTITY_PROVIDER, isIdentityProviderId } from "./identity-provider-id.ts";
export type { IdentityProviderId } from "./identity-provider-id.ts";

export type IdentityProviderEnvironment = PagesEnv;
export type IdentityProvider = typeof AUTHSU;

const AUTHSU = Object.freeze({
  id: IDENTITY_PROVIDER.AUTHSU,
  /** What people call the provider, in running text. */
  label: "authsu",
  accountLabel: "Pages",
  /** authsu names an account's one organization in its ID token
   * (worker/authsu-directory.ts). */
  organizations: true,
  /** New Projects default to shared with the creator's org as editor. */
  defaultOrganizationShare: "editor" as "viewer" | "commenter" | "editor" | null,
  /** Projects default to the own_pages 4-bucket agent policy. */
  defaultAgentPolicyPreset: "own_pages" as AgentPolicyPresetId | null,
  /** Org-shared Projects are discoverable in teammates' `list_projects`. */
  orgProjectDiscovery: true,
});

/** The description of the provider this deployment signs in with. */
export function identityProvider(_env?: IdentityProviderEnvironment | null): IdentityProvider {
  return AUTHSU;
}
