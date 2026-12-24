import * as A from "@automerge/automerge/slim";
import { isIdentityProviderId, type IdentityProviderId } from "../identity-provider-id.ts";
import { isAgentId, type AgentId } from "./agent-id.ts";
import { derivedDocUuid } from "../shared/document-ids.ts";

/** Display fields shared by user, verified agent and organization profiles. */
export type ProfileValues = {
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
};

/** Display values read from or written to a profile document (with optional agent owner). */
export type ProfileSnapshot = ProfileValues & { ownerPrincipal?: string | null };

/** Omitted fields default on insert and stay unchanged on update; null clears text. */
export type ProfilePatch = Partial<ProfileValues>;

/** The provider-namespaced principal used for the person in Pages. */
export type UserProfileKey = { principal: string };

/** A provider-verified, canonical qualified agent ID. */
export type VerifiedAgentProfileKey = { agentId: AgentId };

/** The provider and its organization ID. */
export type OrganizationProfileKey = { provider: IdentityProviderId; organizationId: string };

export type UserProfile = UserProfileKey & ProfileValues;

export type VerifiedAgentProfile = VerifiedAgentProfileKey &
  ProfileValues & { ownerPrincipal: string | null };

export type OrganizationProfile = OrganizationProfileKey & ProfileValues;

export type ProfileKind = "user" | "agent" | "org";

export type ProfileSubjectKey =
  | ({ kind: "user" } & UserProfileKey)
  | ({ kind: "agent" } & VerifiedAgentProfileKey)
  | ({ kind: "org" } & OrganizationProfileKey);

export type ProfileWrite =
  | ({ kind: "user" } & UserProfileKey & ProfileValues)
  | ({ kind: "agent" } & VerifiedAgentProfileKey & {
        ownerPrincipal: string | null;
      } & ProfileValues)
  | ({ kind: "org" } & OrganizationProfileKey & ProfileValues);

export type ProfileInitBatch = {
  users?: readonly (UserProfileKey & ProfilePatch)[];
  agents?: readonly (VerifiedAgentProfileKey & { ownerPrincipal: string | null } & ProfilePatch)[];
  organizations?: readonly (OrganizationProfileKey & ProfilePatch)[];
};

/**
 * Automerge document payload for a single profile subject. Raw principal and
 * organization identifiers are never stored here; identity lives only in the
 * hashed document ID.
 */
export type ProfileDoc = {
  v: 1;
  kind: ProfileKind;
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
  ownerPrincipal?: string | null;
};

export const PROFILE_USER_LABEL = "pages-profile-user";
export const PROFILE_AGENT_LABEL = "pages-profile-agent";
export const PROFILE_ORG_LABEL = "pages-profile-org";

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const isProfileKind = (value: unknown): value is ProfileKind =>
  value === "user" || value === "agent" || value === "org";

function assertPrincipal(principal: string): void {
  if (typeof principal !== "string" || principal.length === 0) {
    throw new TypeError("principal must be non-empty");
  }
}

function assertAgentId(agentId: AgentId): void {
  if (!isAgentId(agentId)) {
    throw new TypeError("agentId must be a valid canonical AgentId");
  }
}

function assertOrgKey(provider: IdentityProviderId, organizationId: string): void {
  if (!isIdentityProviderId(provider)) {
    throw new TypeError("provider must be a valid IdentityProviderId");
  }
  if (typeof organizationId !== "string" || organizationId.length === 0) {
    throw new TypeError("organizationId must be non-empty");
  }
}

function assertOwnerPrincipal(ownerPrincipal: unknown): void {
  if (
    ownerPrincipal !== undefined &&
    ownerPrincipal !== null &&
    (typeof ownerPrincipal !== "string" || ownerPrincipal.length === 0)
  ) {
    throw new TypeError("ownerPrincipal must be non-empty or null");
  }
}

function assertProfileValues(values: ProfileSnapshot): void {
  if (!isMap(values)) {
    throw new TypeError("Profile values must be an object");
  }
  if (values.displayName !== null && typeof values.displayName !== "string") {
    throw new TypeError("displayName must be a string or null");
  }
  if (values.pictureUrl !== null && typeof values.pictureUrl !== "string") {
    throw new TypeError("pictureUrl must be a string or null");
  }
  if (typeof values.removed !== "boolean") {
    throw new TypeError("removed must be a boolean");
  }
  assertOwnerPrincipal(values.ownerPrincipal);
}

function assertAgentOwner(ownerPrincipal: string | null, removed: boolean): void {
  assertOwnerPrincipal(ownerPrincipal);
  if (ownerPrincipal === null && !removed) {
    throw new TypeError("Agent profile requires ownerPrincipal unless removed is true");
  }
}

/** Deterministic UUIDv4 for a user profile document. */
export async function userProfileDocUuid(principal: string): Promise<string> {
  assertPrincipal(principal);
  return derivedDocUuid(PROFILE_USER_LABEL, principal);
}

/** Deterministic UUIDv4 for a verified agent profile document. */
export async function agentProfileDocUuid(agentId: AgentId): Promise<string> {
  assertAgentId(agentId);
  return derivedDocUuid(PROFILE_AGENT_LABEL, agentId);
}

/** Deterministic UUIDv4 for an organization profile document. */
export async function orgProfileDocUuid(
  provider: IdentityProviderId,
  organizationId: string,
): Promise<string> {
  assertOrgKey(provider, organizationId);
  return derivedDocUuid(PROFILE_ORG_LABEL, `${provider}\0${organizationId}`);
}

/** Deterministic UUIDv4 for any profile subject key. */
export async function profileDocUuid(key: ProfileSubjectKey): Promise<string> {
  switch (key.kind) {
    case "user":
      return userProfileDocUuid(key.principal);
    case "agent":
      return agentProfileDocUuid(key.agentId);
    case "org":
      return orgProfileDocUuid(key.provider, key.organizationId);
    default:
      throw new TypeError("Invalid profile subject kind");
  }
}

/** Canonical lowercase hex tree ID for a user profile document. */
export async function userProfileTreeId(principal: string): Promise<string> {
  return (await userProfileDocUuid(principal)).replaceAll("-", "");
}

/** Canonical lowercase hex tree ID for a verified agent profile document. */
export async function agentProfileTreeId(agentId: AgentId): Promise<string> {
  return (await agentProfileDocUuid(agentId)).replaceAll("-", "");
}

/** Canonical lowercase hex tree ID for an organization profile document. */
export async function orgProfileTreeId(
  provider: IdentityProviderId,
  organizationId: string,
): Promise<string> {
  return (await orgProfileDocUuid(provider, organizationId)).replaceAll("-", "");
}

/** Canonical lowercase hex tree ID for any profile subject key. */
export async function profileTreeId(key: ProfileSubjectKey): Promise<string> {
  return (await profileDocUuid(key)).replaceAll("-", "");
}

/** Hex of 16 bytes: the genesis actor for a profile document. */
function genesisActor(uuid: string): string {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("Invalid profile document id");
  return hex;
}

/**
 * A profile document's first change: a pure function of its kind and document
 * UUID, so two hosts creating the same profile document produce byte-identical
 * genesis changes and heads. Nothing else writes with this actor.
 */
export function profileGenesis(kind: ProfileKind, uuid: string): A.Doc<ProfileDoc> {
  if (!isProfileKind(kind)) {
    throw new TypeError("Invalid profile kind");
  }
  return A.change(
    A.init({ actor: genesisActor(uuid) }) as A.Doc<ProfileDoc>,
    { time: 0, message: "profile document" },
    (doc) => {
      doc.v = 1;
      doc.kind = kind;
      doc.displayName = null;
      doc.pictureUrl = null;
      doc.removed = false;
      if (kind === "agent") {
        doc.ownerPrincipal = null;
      }
    },
  );
}

/** Read display values (and agent ownerPrincipal) from a ProfileDoc, or null if malformed. */
export function readProfileDoc(doc: unknown): ProfileSnapshot | null {
  if (!isMap(doc)) return null;
  if (doc.v !== 1 || !isProfileKind(doc.kind)) return null;
  if (doc.displayName !== null && typeof doc.displayName !== "string") return null;
  if (doc.pictureUrl !== null && typeof doc.pictureUrl !== "string") return null;
  if (typeof doc.removed !== "boolean") return null;
  if (doc.kind === "agent") {
    const owner = doc.ownerPrincipal === undefined ? null : doc.ownerPrincipal;
    if (owner !== null && (typeof owner !== "string" || owner.length === 0)) return null;
    return {
      displayName: doc.displayName,
      pictureUrl: doc.pictureUrl,
      removed: doc.removed,
      ownerPrincipal: owner,
    };
  }
  return {
    displayName: doc.displayName,
    pictureUrl: doc.pictureUrl,
    removed: doc.removed,
  };
}

function includesAgentOwner(
  previous: ProfileSnapshot | null,
  next: ProfileSnapshot,
  isAgent?: boolean,
): boolean {
  if (isAgent !== undefined) return isAgent;
  return next.ownerPrincipal !== undefined || previous?.ownerPrincipal !== undefined;
}

/**
 * Resolve an incoming profile observation against the previous state.
 * Tombstone observations (`removed: true`) with `null` fields preserve
 * previously recorded `displayName`, `pictureUrl`, and `ownerPrincipal`.
 */
export function resolveProfileUpdate(
  previous: ProfileSnapshot | null,
  next: ProfileSnapshot,
  isAgent?: boolean,
): ProfileSnapshot {
  assertProfileValues(next);
  if (previous !== null) {
    assertProfileValues(previous);
  }
  const displayName =
    next.removed && next.displayName === null ? (previous?.displayName ?? null) : next.displayName;
  const pictureUrl =
    next.removed && next.pictureUrl === null ? (previous?.pictureUrl ?? null) : next.pictureUrl;
  const removed = next.removed;

  if (includesAgentOwner(previous, next, isAgent)) {
    const incomingOwner = next.ownerPrincipal ?? null;
    const ownerPrincipal =
      next.removed && incomingOwner === null ? (previous?.ownerPrincipal ?? null) : incomingOwner;
    assertAgentOwner(ownerPrincipal, removed);
    return { displayName, pictureUrl, removed, ownerPrincipal };
  }
  return { displayName, pictureUrl, removed };
}

/**
 * Whether applying `next` over `previous` changes any resolved display field
 * (`displayName`, `pictureUrl`, `removed`, plus `ownerPrincipal` for agents).
 */
export function profileDisplayChanged(
  previous: ProfileSnapshot | null,
  next: ProfileSnapshot,
  isAgent?: boolean,
): boolean {
  const resolved = resolveProfileUpdate(previous, next, isAgent);
  if (previous === null) return true;
  return (
    previous.displayName !== resolved.displayName ||
    previous.pictureUrl !== resolved.pictureUrl ||
    previous.removed !== resolved.removed ||
    (resolved.ownerPrincipal !== undefined &&
      (previous.ownerPrincipal ?? null) !== resolved.ownerPrincipal)
  );
}

/**
 * Apply profile values inside an `A.change` callback, resolving tombstone
 * preservation against the live document and mutating only keys whose values
 * differ so no-op updates emit zero Automerge operations.
 */
export function applyProfileValues(doc: ProfileDoc, values: ProfileSnapshot): void {
  const current = readProfileDoc(doc);
  if (!current) {
    throw new TypeError("Invalid profile document");
  }
  const resolved = resolveProfileUpdate(current, values, doc.kind === "agent");
  if (doc.displayName !== resolved.displayName) doc.displayName = resolved.displayName;
  if (doc.pictureUrl !== resolved.pictureUrl) doc.pictureUrl = resolved.pictureUrl;
  if (doc.removed !== resolved.removed) doc.removed = resolved.removed;
  if (doc.kind === "agent" && doc.ownerPrincipal !== resolved.ownerPrincipal) {
    doc.ownerPrincipal = resolved.ownerPrincipal;
  }
}

export type ProfileWriteState =
  | "idle"
  | "fetching"
  | "fetching-dirty"
  | "committing"
  | "committing-dirty";

export type ProfileWriteEvent = "hint" | "fetched" | "failed" | "committed";

const PROFILE_WRITE_TRANSITIONS: Record<
  ProfileWriteState,
  Partial<Record<ProfileWriteEvent, ProfileWriteState>>
> = {
  idle: { hint: "fetching" },
  fetching: { hint: "fetching-dirty", fetched: "committing", failed: "idle" },
  "fetching-dirty": { fetched: "committing-dirty", failed: "idle" },
  committing: { hint: "committing-dirty", committed: "idle", failed: "idle" },
  "committing-dirty": { committed: "fetching", failed: "idle" },
};

/** Pure transition function for a single profile subject's refresh/write lifecycle. */
export function profileWriteStep(
  state: ProfileWriteState,
  event: ProfileWriteEvent,
): ProfileWriteState {
  return PROFILE_WRITE_TRANSITIONS[state][event] ?? state;
}
