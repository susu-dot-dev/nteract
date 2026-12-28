export type AgentRole = "viewer" | "commenter" | "editor";
export type PeopleRole = "viewer" | "commenter" | "contractor" | "editor";
/** People override roles valid on an individual Page. "contractor" is a
 * Project-level role (create & edit own Pages, comment on others') and has no
 * distinct effect on a single Page beyond "commenter". */
export type PagePeopleRole = AgentRole;
export const PEOPLE_ROLES: readonly PeopleRole[] = Object.freeze([
  "viewer",
  "commenter",
  "contractor",
  "editor",
]);
export const PAGE_PEOPLE_ROLES: readonly PagePeopleRole[] = Object.freeze([
  "viewer",
  "commenter",
  "editor",
]);
export const isPeopleRole = (value: unknown): value is PeopleRole =>
  typeof value === "string" && (PEOPLE_ROLES as readonly string[]).includes(value);
export const isPagePeopleRole = (value: unknown): value is PagePeopleRole =>
  typeof value === "string" && (PAGE_PEOPLE_ROLES as readonly string[]).includes(value);
/** Whether a Project People role grants a Page creator edit + Page-override
 * authority on Pages they created (aligned with the unified bucket model:
 * Contractor and Editor grant own-Page edit; Reader and Reviewer cap creators
 * to Read / Comment just like Agents). */
export const peopleRoleAllowsOwnPageEdit = (role: PeopleRole | null | undefined): boolean =>
  role === "contractor" || role === "editor";
export const PEOPLE_ROLE_LABELS: Readonly<Record<PeopleRole, string>> = Object.freeze({
  viewer: "Reader",
  commenter: "Reviewer",
  contractor: "Contractor",
  editor: "Editor",
});
export const PEOPLE_ROLE_DESCRIPTIONS: Readonly<Record<PeopleRole, string>> = Object.freeze({
  viewer: "Can read Pages. Cannot create, comment, or edit.",
  commenter: "Can read and comment. Cannot create or edit.",
  contractor: "Creates Pages and edits the ones they created. Comments on other Pages.",
  editor: "Creates Pages and edits any Page in this Project.",
});
export const PAGE_PEOPLE_ROLE_DESCRIPTIONS: Readonly<Record<PagePeopleRole, string>> =
  Object.freeze({
    viewer: "Can read this Page. Cannot comment or edit.",
    commenter: "Can read and comment on this Page. Cannot edit.",
    editor: "Can edit this Page.",
  });
export const PAGE_AGENT_PRESET_DESCRIPTIONS: Readonly<Record<AgentPolicyPresetId, string>> =
  Object.freeze({
    read: "Can read this Page. Cannot comment or edit.",
    comment: "Can read and comment on this Page. Cannot edit.",
    own_pages: "Only the agent that created this Page can edit it. Other agents can comment.",
    user_pages: "The creator's agents can edit this Page. Other people's agents can comment.",
    edit: "Any agent with access can edit this Page.",
  });
export const peopleRoleToLinkRole = (role: PeopleRole): AgentRole =>
  role === "contractor" ? "commenter" : role;
export const peopleRoleToPresetId = (
  role: PeopleRole | null | undefined,
): AgentPolicyPresetId | null =>
  role === "viewer"
    ? "read"
    : role === "commenter"
      ? "comment"
      : role === "contractor"
        ? "own_pages"
        : role === "editor"
          ? "edit"
          : null;

export type PageAuthorBucket = "self" | "own_user" | "other_agent" | "other_user";

export type AgentPolicy = {
  create: boolean;
  self: AgentRole;
  own_user: AgentRole;
  other_agent: AgentRole;
  other_user: AgentRole;
};

export type AgentPolicyPresetId = "read" | "comment" | "own_pages" | "user_pages" | "edit";
/** Accepted per-Page agent override: legacy 3-role cap or full 5-level preset ID. */
export type AgentRoleOverride = AgentRole | AgentPolicyPresetId;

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
    label: "Reader",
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
    label: "Reviewer",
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
    label: "Contractor",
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
    label: "Co-author",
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
    label: "Editor",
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

export function isAgentRoleOverride(value: unknown): value is AgentRoleOverride {
  return isAgentRole(value) || isAgentPolicyPresetId(value);
}

/** Map a per-Page `agentRoleOverride` (legacy role or preset ID) to its preset ID. */
export function agentRoleOverrideToPreset(
  value: AgentRoleOverride | string | null | undefined,
): AgentPolicyPresetId | null {
  if (value === "viewer" || value === "read") return "read";
  if (value === "commenter" || value === "comment") return "comment";
  if (value === "own_pages") return "own_pages";
  if (value === "user_pages") return "user_pages";
  if (value === "editor" || value === "edit") return "edit";
  return null;
}

/** Ordering for `agentRoleOverride` during commit-barrier narrowing. */
export function agentRoleOverrideRank(
  value: AgentRoleOverride | string | null | undefined,
): number {
  const preset = agentRoleOverrideToPreset(value);
  if (preset === "read") return 1;
  if (preset === "comment") return 2;
  if (preset === "own_pages") return 3;
  if (preset === "user_pages") return 4;
  if (preset === "edit") return 5;
  return 0;
}

/** Ordering for `peopleRoleOverride` during commit-barrier narrowing. */
export function peopleRoleRank(value: PeopleRole | string | null | undefined): number {
  if (value === "viewer") return 1;
  if (value === "commenter") return 2;
  if (value === "contractor") return 3;
  if (value === "editor") return 4;
  return 0;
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
