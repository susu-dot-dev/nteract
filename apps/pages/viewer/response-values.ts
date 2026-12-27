// Values received over HTTP retain their additional fields for consumers that
// interpret them. Check the fields used by each route before exposing its type.
import type { IdentityProviderId } from "../identity-provider-id.ts";
import { actorPairKey } from "../model/agent-id.ts";
import type { BrowserSessionValue } from "./browser-session.ts";
import type { SharingAccessValue } from "./sharing-access.ts";

export const isResponseObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const optionalArray = (value: unknown, matches: (item: unknown) => boolean) =>
  value === undefined || (Array.isArray(value) && value.every(matches));
const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean";

export function invalidPayload(message: string) {
  return Object.assign(new Error(message), { code: "INVALID_RESPONSE" });
}

function checked<T>(matches: (value: unknown) => value is T) {
  return (value: unknown): T => {
    if (!matches(value)) throw invalidPayload("Invalid Pages response");
    return value;
  };
}
export function publicIdentity(
  value: unknown,
): value is NonNullable<BrowserSessionValue["identity"]> {
  return (
    isResponseObject(value) &&
    typeof value.principal === "string" &&
    [value.displayName, value.driver].every(optionalText)
  );
}
export const browserSessionResponse = checked(isBrowserSession);
export type OrganizationProfileRef = {
  provider: IdentityProviderId;
  id: string;
  /** Membership lease expiry in epoch ms, when carried by `/api/auth/session`. */
  expiresAt?: number;
};

const AGENT_AVATAR_PATH = /^\/api\/agent-avatars\/av_[A-Za-z0-9_-]{22}$/;

function isBrowserSession(value: unknown): value is BrowserSessionValue {
  if (
    !isResponseObject(value) ||
    !(value.identity === null || publicIdentity(value.identity)) ||
    !optionalFlag(value.canWrite) ||
    !optionalArray(
      value.organizationRefs,
      (o) =>
        isResponseObject(o) &&
        typeof o.provider === "string" &&
        o.provider.length > 0 &&
        typeof o.id === "string" &&
        o.id.length > 0 &&
        (o.expiresAt === undefined ||
          (typeof o.expiresAt === "number" && Number.isFinite(o.expiresAt))),
    ) ||
    !optionalFlag(value.accountControls) ||
    !optionalFlag(value.hasConnectedAgent)
  )
    return false;
  const menu = value.accountMenu;
  return (
    menu === undefined ||
    (isResponseObject(menu) &&
      optionalText(menu.email) &&
      optionalText(menu.picture) &&
      (menu.defaultProjectVisibility === undefined ||
        menu.defaultProjectVisibility === "private" ||
        menu.defaultProjectVisibility === "organization") &&
      optionalArray(menu.organizations, (name) => typeof name === "string"))
  );
}
function isSharingAccess(value: unknown): value is SharingAccessValue {
  if (!isResponseObject(value)) return false;
  const { access, owner } = value;
  return (
    isResponseObject(access) &&
    optionalFlag(access.canManageAccess) &&
    (access.revision === undefined || typeof access.revision === "number") &&
    (owner === undefined || (isResponseObject(owner) && optionalText(owner.principal)))
  );
}
export const sharingAccessResponse = checked(isSharingAccess);
/** What a sharing change answers: the access revision it left. */
export type SharingReceipt = { revision: number };
export const sharingReceiptResponse = checked(
  (value: unknown): value is SharingReceipt =>
    isResponseObject(value) && Number.isSafeInteger(value.revision),
);

export type SubjectProfile = {
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
  /** Present on Page subject-profile responses, not the inbox response. */
  revision?: number;
};
export type SubjectProfiles = {
  users: Record<string, SubjectProfile>;
  agents: Record<string, SubjectProfile>;
  /** Page lookups carry exact host-admitted pairs; inbox responses do not. */
  agentPairs?: Record<string, SubjectProfile>;
  /** Registered custom avatar paths (`/api/agent-avatars/av_…`) for unverified agents, keyed by `agentPictureKey`. */
  agentAvatars?: Record<string, string>;
  /** Live synced organization profiles for the signed-in reader, keyed by organization id. */
  organizations?: Record<string, SubjectProfile>;
};

export const ownProfileEntry = <T>(
  map: Readonly<Record<string, T>> | null | undefined,
  key: string | null | undefined,
): T | undefined => (map && key && Object.hasOwn(map, key) ? map[key] : undefined);

export function subjectAgentProfile(
  profiles: SubjectProfiles | null | undefined,
  principal: string | null | undefined,
  actorId: string | null | undefined,
): SubjectProfile | undefined {
  if (!principal || !actorId || !profiles) return undefined;
  return profiles.agentPairs
    ? ownProfileEntry(profiles.agentPairs, actorPairKey(principal, actorId))
    : ownProfileEntry(profiles.agents, actorId);
}

export function readProfiles(value: unknown): SubjectProfiles {
  const users: Record<string, SubjectProfile> = Object.create(null);
  const agents: Record<string, SubjectProfile> = Object.create(null);
  if (!isResponseObject(value)) return { users, agents };
  const readRecord = (source: unknown, target: Record<string, SubjectProfile>) => {
    if (!isResponseObject(source)) return;
    for (const [key, profile] of Object.entries(source)) {
      if (!isResponseObject(profile) || typeof profile.removed !== "boolean") continue;
      if (!(profile.displayName === null || typeof profile.displayName === "string")) continue;
      if (!(profile.pictureUrl === null || typeof profile.pictureUrl === "string")) continue;
      target[key] = {
        displayName: profile.displayName,
        pictureUrl: profile.pictureUrl,
        removed: profile.removed,
        ...(Number.isSafeInteger(profile.revision) && (profile.revision as number) > 0
          ? { revision: profile.revision as number }
          : {}),
      };
    }
  };
  readRecord(value.users, users);
  readRecord(value.agents, agents);
  const result: SubjectProfiles = { users, agents };
  if (isResponseObject(value.agentPairs)) {
    const agentPairs: Record<string, SubjectProfile> = Object.create(null);
    readRecord(value.agentPairs, agentPairs);
    result.agentPairs = agentPairs;
  }
  if (isResponseObject(value.agentAvatars)) {
    const agentAvatars: Record<string, string> = Object.create(null);
    for (const [key, url] of Object.entries(value.agentAvatars)) {
      if (typeof url === "string" && AGENT_AVATAR_PATH.test(url)) agentAvatars[key] = url;
    }
    if (Object.keys(agentAvatars).length > 0) result.agentAvatars = agentAvatars;
  }
  if (isResponseObject(value.organizations)) {
    const organizations: Record<string, SubjectProfile> = Object.create(null);
    readRecord(value.organizations, organizations);
    if (Object.keys(organizations).length > 0) result.organizations = organizations;
  }
  return result;
}
