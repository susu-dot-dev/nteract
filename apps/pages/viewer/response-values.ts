// Values received over HTTP retain their additional fields for consumers that
// interpret them. Check the fields used by each route before exposing its type.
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
function isBrowserSession(value: unknown): value is BrowserSessionValue {
  if (
    !isResponseObject(value) ||
    !(value.identity === null || publicIdentity(value.identity)) ||
    !optionalFlag(value.canWrite)
  )
    return false;
  const menu = value.accountMenu;
  return (
    menu === undefined ||
    (isResponseObject(menu) &&
      optionalText(menu.email) &&
      optionalText(menu.picture) &&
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
};

export function subjectAgentProfile(
  profiles: SubjectProfiles | null | undefined,
  principal: string | null | undefined,
  actorId: string | null | undefined,
): SubjectProfile | undefined {
  if (!principal || !actorId || !profiles) return undefined;
  return profiles.agentPairs
    ? profiles.agentPairs[JSON.stringify([principal, actorId])]
    : profiles.agents[actorId];
}

export function readProfiles(value: unknown): SubjectProfiles {
  const users: Record<string, SubjectProfile> = Object.create(null);
  const agents: Record<string, SubjectProfile> = Object.create(null);
  if (!isResponseObject(value)) return { users, agents };
  for (const [source, target] of [
    [value.users, users],
    [value.agents, agents],
  ] as const) {
    if (!isResponseObject(source)) continue;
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
  }
  return { users, agents };
}
