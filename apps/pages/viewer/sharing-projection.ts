import { fnv1a } from "./string-hash.ts";

export type LinkRole = "viewer" | "commenter" | "editor";
export type DirectMemberInfo = { displayName?: string | null; email?: string | null };
export type DirectMemberNameEntry = { principal?: string; displayName?: string | null };
export type DirectMemberLabelOptions = {
  disambiguate?: boolean;
  duplicateNames?: ReadonlySet<string>;
};
export type OrganizationOption = { id: string; name: string };
export type StoredOrganizationAccess = { id: string; name: string; role: LinkRole };
export type SharingProjectionInput = {
  access?: { canManageAccess?: boolean };
  emailInvitationsClaimable?: boolean;
  organizationOptions?: readonly unknown[];
  organizationProof?: Record<string, unknown> | null;
  organizationAccess?: { id?: unknown; name?: unknown; role?: unknown } | null;
  organizationAccessOwnerVerified?: boolean;
};
export type OrganizationSharingProjection = {
  selected: string;
  stored: StoredOrganizationAccess | null;
  unverified: boolean;
  expired: string | null;
  options: { value: string; label: string; disabled: boolean; id: string; name: string }[];
};
export type LinkAccessOption = {
  value: string;
  label: string;
  disabled: boolean;
  kind?: "organization";
  id?: string;
  name?: string;
};
export type LinkAccessProjection = {
  selected: string;
  organization: StoredOrganizationAccess | null;
  role: LinkRole | null;
  unverified: boolean;
  expired: { kind: "organization"; name: string } | null;
  options: LinkAccessOption[];
};

const MAX_DISPLAY_NAME_LENGTH = 128;

function usableDisplayName(displayName: string | null | undefined): string {
  const trimmed = typeof displayName === "string" ? displayName.trim() : "";
  if (!trimmed) return "";
  return trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

/**
 * Normalized display names that appear more than once across a Current access
 * list (owner plus direct members), ignoring blank names.
 */
export function duplicateDirectMemberNames(entries: Iterable<DirectMemberNameEntry>): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    const name = usableDisplayName(entry.displayName);
    if (!name) continue;
    const normalized = name.toLowerCase();
    if (seen.has(normalized)) duplicates.add(normalized);
    else seen.add(normalized);
  }
  return duplicates;
}

/**
 * Display fields for one direct collaborator row. Missing profile names use a
 * neutral account reference, which also disambiguates unnamed members without
 * exposing their principal strings.
 */
export function directMemberLabel(
  principal: string,
  member: DirectMemberInfo,
  options?: DirectMemberLabelOptions,
): { label: string; actionLabel?: string; title?: string; detail: string } {
  const uuid = /:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.exec(principal)?.[1];
  const reference = `Account ${uuid ?? fnv1a(principal).toString(16).padStart(8, "0")}`;
  const name = usableDisplayName(member.displayName);
  const email = typeof member.email === "string" ? member.email.trim() : "";
  if (!name) {
    return {
      label: reference,
      detail: "",
    };
  }
  const disambiguate =
    Boolean(options?.disambiguate) || Boolean(options?.duplicateNames?.has(name.toLowerCase()));
  const qualifier = email || reference;
  return {
    label: name,
    ...(disambiguate && { actionLabel: `${name}, ${qualifier}`, title: `${name}, ${qualifier}` }),
    detail: email || (disambiguate ? reference : ""),
  };
}

/**
 * The roles a link audience grants, weakest first.
 */
const LINK_ROLES: readonly LinkRole[] = ["viewer", "commenter", "editor"];

const isLinkRole = (role: unknown): role is LinkRole =>
  typeof role === "string" && LINK_ROLES.includes(role as LinkRole);

// Organizations follow host-owned rules. organizationOptions are the
// organizations the owner proves membership in now; organizationProof reports
// each option and the stored grant as verified, expired or missing. A stored
// grant the owner can't prove now stays visible, flagged and withdrawable.
// An option's value is its listing audience key, `org:<encoded id>`.

const organizationValue = (id: string) => `org:${encodeURIComponent(id)}`;

const organizationEntry = (
  value: unknown,
): value is { id: string; name: string; role?: unknown } => {
  if (!value || typeof value !== "object") return false;
  const record = value as { id?: unknown; name?: unknown };
  return (
    typeof record.id === "string" && !!record.id && typeof record.name === "string" && !!record.name
  );
};

export function organizationSharingProjection(
  value: SharingProjectionInput | null | undefined,
): OrganizationSharingProjection | null {
  if (!value?.access?.canManageAccess || !Array.isArray(value.organizationOptions)) return null;

  const verified: OrganizationOption[] = [];
  for (const option of value.organizationOptions)
    if (organizationEntry(option) && !verified.some(({ id }) => id === option.id))
      verified.push({ id: option.id, name: option.name });
  const proof =
    value.organizationProof &&
    typeof value.organizationProof === "object" &&
    !Array.isArray(value.organizationProof)
      ? value.organizationProof
      : {};
  const rawAccess = value.organizationAccess;

  const stored: StoredOrganizationAccess | null =
    organizationEntry(rawAccess) && isLinkRole(rawAccess.role)
      ? {
          id: rawAccess.id,
          name: rawAccess.name,
          role: rawAccess.role,
        }
      : null;
  const unverified = !!stored && value.organizationAccessOwnerVerified === false;
  const choices = [...verified];
  if (stored && !choices.some(({ id }) => id === stored.id))
    choices.push({ id: stored.id, name: stored.name });
  if (!choices.length) return null;
  return {
    selected: stored ? organizationValue(stored.id) : "",
    stored,
    unverified,
    // Only the stored grant's lapsed proof is something signing in restores.
    expired: stored && unverified && proof[stored.id] === "expired" ? stored.name : null,
    options: choices.map(({ id, name }) => ({
      value: organizationValue(id),
      label: `Anyone in ${name} with the link`,
      disabled: !verified.some((option) => option.id === id),
      id,
      name,
    })),
  };
}

/**
 * The owner's "Link access" control: Restricted, then each organization.
 * `organization` is the stored organization grant, `role` its role (null when
 * Restricted), and `expired` names the organization whose proof a fresh
 * sign-in restores.
 */
export function linkAccessProjection(
  value: SharingProjectionInput | null | undefined,
): LinkAccessProjection | null {
  const organization = organizationSharingProjection(value);
  if (!organization) return null;
  const stored = organization.stored ?? null;
  return {
    selected: organization.selected || "",
    organization: stored,
    role: stored?.role ?? null,
    unverified: Boolean(organization.unverified),
    expired: organization.expired ? { kind: "organization", name: organization.expired } : null,
    options: [
      { value: "", label: "Restricted", disabled: false },
      ...organization.options.map(
        (option): LinkAccessOption => ({
          ...option,
          kind: "organization",
          disabled: option.disabled,
        }),
      ),
    ],
  };
}
