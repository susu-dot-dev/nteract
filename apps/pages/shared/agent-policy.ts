export type AgentRole = "viewer" | "commenter" | "editor";

export type PageAuthorBucket = "self" | "own_user" | "other_agent" | "other_user";

export type AgentPolicy = {
  create: boolean;
  self: AgentRole;
  own_user: AgentRole;
  other_agent: AgentRole;
  other_user: AgentRole;
};

export type AgentPolicyPresetId = "read" | "comment" | "own_pages" | "user_pages" | "edit";

export type AgentPolicyPreset = {
  id: AgentPolicyPresetId;
  label: string;
  description: string;
  policy: Readonly<AgentPolicy>;
};

export const DEFAULT_AGENT_POLICY_PRESET: AgentPolicyPresetId = "own_pages";

export const AGENT_POLICY_PRESETS: readonly AgentPolicyPreset[] = Object.freeze([
  Object.freeze({
    id: "read" as const,
    label: "Read",
    description: "Can read Pages. Cannot create, comment, or edit.",
    policy: Object.freeze({
      create: false,
      self: "viewer",
      own_user: "viewer",
      other_agent: "viewer",
      other_user: "viewer",
    }),
  }),
  Object.freeze({
    id: "comment" as const,
    label: "Read + Comment",
    description: "Can read and comment. Cannot create or edit.",
    policy: Object.freeze({
      create: false,
      self: "commenter",
      own_user: "commenter",
      other_agent: "commenter",
      other_user: "commenter",
    }),
  }),
  Object.freeze({
    id: "own_pages" as const,
    label: "Create + Edit own",
    description: "Creates Pages and edits the ones it created. Comments on other Pages.",
    policy: Object.freeze({
      create: true,
      self: "editor",
      own_user: "commenter",
      other_agent: "commenter",
      other_user: "commenter",
    }),
  }),
  Object.freeze({
    id: "user_pages" as const,
    label: "Edit user's pages",
    description:
      "Creates Pages and edits its own and its user's Pages. Comments on everyone else's.",
    policy: Object.freeze({
      create: true,
      self: "editor",
      own_user: "editor",
      other_agent: "commenter",
      other_user: "commenter",
    }),
  }),
  Object.freeze({
    id: "edit" as const,
    label: "Edit",
    description: "Creates Pages and edits any Page in this Project.",
    policy: Object.freeze({
      create: true,
      self: "editor",
      own_user: "editor",
      other_agent: "editor",
      other_user: "editor",
    }),
  }),
]);

export const DEFAULT_AGENT_POLICY: Readonly<AgentPolicy> = AGENT_POLICY_PRESETS.find(
  (preset) => preset.id === DEFAULT_AGENT_POLICY_PRESET,
)!.policy;

const VALID_ROLES: ReadonlySet<string> = new Set(["viewer", "commenter", "editor"]);
const PRESETS_BY_ID: ReadonlyMap<string, AgentPolicyPreset> = new Map(
  AGENT_POLICY_PRESETS.map((preset) => [preset.id, preset]),
);

export const PAGE_AGENT_ROLE_LABELS: Readonly<Record<AgentRole, string>> = Object.freeze({
  viewer: "Read",
  commenter: "Read + Comment",
  editor: "Edit",
});

export function isAgentRole(value: unknown): value is AgentRole {
  return typeof value === "string" && VALID_ROLES.has(value);
}

export function isAgentPolicy(value: unknown): value is AgentPolicy {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.create === "boolean" &&
    isAgentRole(record.self) &&
    isAgentRole(record.own_user) &&
    isAgentRole(record.other_agent) &&
    isAgentRole(record.other_user)
  );
}

export function isAgentPolicyPresetId(value: unknown): value is AgentPolicyPresetId {
  return typeof value === "string" && PRESETS_BY_ID.has(value);
}

export function presetToAgentPolicy(presetId: AgentPolicyPresetId): AgentPolicy {
  const preset = PRESETS_BY_ID.get(presetId);
  if (!preset) throw new Error(`Unknown agent policy preset: ${String(presetId)}`);
  return { ...preset.policy };
}

export function agentPolicyToPreset(
  policy: AgentPolicy | null | undefined,
): AgentPolicyPresetId | null {
  if (!isAgentPolicy(policy)) return null;
  for (const preset of AGENT_POLICY_PRESETS) {
    if (
      preset.policy.create === policy.create &&
      preset.policy.self === policy.self &&
      preset.policy.own_user === policy.own_user &&
      preset.policy.other_agent === policy.other_agent &&
      preset.policy.other_user === policy.other_user
    )
      return preset.id;
  }
  return null;
}

export function agentPolicyPreset(
  presetId: AgentPolicyPresetId | null | undefined,
): AgentPolicyPreset | null {
  return presetId ? (PRESETS_BY_ID.get(presetId) ?? null) : null;
}

/**
 * Legacy helper: map an older flat `agentDefaultRole` string to the closest
 * `AgentPolicy` so stored records keep working seamlessly.
 */
export function resolveAgentPolicy(
  policy: unknown,
  legacyDefaultRole?: unknown,
): AgentPolicy | null {
  if (isAgentPolicy(policy)) return { ...policy };
  if (legacyDefaultRole === "viewer") return presetToAgentPolicy("read");
  if (legacyDefaultRole === "commenter") return presetToAgentPolicy("own_pages");
  if (legacyDefaultRole === "editor") return presetToAgentPolicy("edit");
  return null;
}

/**
 * Classify a Page relative to a calling agent into one of four mutually
 * exclusive author buckets:
 *   1. `self`        - this exact agent created the Page
 *   2. `other_agent` - a different agent created the Page
 *   3. `own_user`    - the calling agent's owning person created the Page
 *   4. `other_user`  - another person created the Page
 * Legacy Pages with no `creator` fall back to `owner`.
 */
export function classifyPageAuthor(
  callerPrincipal: string | undefined,
  callerAgentId: string,
  page: {
    creator_principal?: string | null;
    creator_agent_id?: string | null;
    owner?: string | null;
  },
): PageAuthorBucket {
  if (page.creator_agent_id) {
    return page.creator_agent_id === callerAgentId ? "self" : "other_agent";
  }
  const author = page.creator_principal ?? page.owner ?? null;
  return author && callerPrincipal && author === callerPrincipal ? "own_user" : "other_user";
}
