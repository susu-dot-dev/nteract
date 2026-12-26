import { actorPairKey, normalizeReadAgentId } from "../model/agent-id.ts";
import { isAgentAuthor } from "../model/comment-actor.ts";
import { agentPictureKey, agentProfileLabel, agentProfileSlug } from "../shared/agent-avatars.ts";
import {
  ownProfileEntry,
  subjectAgentProfile,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";

export { actorPairKey };
export type { SubjectProfile, SubjectProfiles };
export type SubjectAuthor = {
  principal?: string;
  driver?: string;
  actor?: { id?: unknown } | null;
  agent?: { name?: unknown } | null;
};

export function subjectTargets(authors: readonly (SubjectAuthor | null | undefined)[]): string {
  const principals = new Set<string>();
  const actors = new Map<string, { principal: string; actorId: string }>();
  const agents = new Map<string, { principal: string; agent: string }>();
  for (const author of authors) {
    if (!author?.principal) continue;
    principals.add(author.principal);
    const actorId = normalizeReadAgentId(author.actor?.id);
    if (actorId) {
      actors.set(actorPairKey(author.principal, actorId), {
        principal: author.principal,
        actorId,
      });
    } else if (!author.actor?.id && isAgentAuthor(author)) {
      const label = agentProfileLabel({
        agentName: author.agent?.name,
        driver: author.driver,
      });
      const slug = agentProfileSlug(label);
      const key = slug ? agentPictureKey(author.principal, slug) : null;
      if (slug && key && !agents.has(key)) {
        agents.set(key, { principal: author.principal, agent: slug });
      }
    }
  }
  const sortedActors = [...actors.values()].sort(
    (a, b) =>
      (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
      (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0),
  );
  const sortedAgents = [...agents.values()].sort(
    (a, b) =>
      (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
      (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0),
  );
  return JSON.stringify({
    principals: [...principals].sort(),
    actors: sortedActors,
    ...(sortedAgents.length > 0 && { agents: sortedAgents }),
  });
}

export type ProfileBridgeScope = {
  /** Signed-in cookie principal to sync profiles under, or null when signed out. */
  reader: string | null;
  /** Open Page ID eligible for Page-scoped profile grants under `reader`, or undefined. */
  pageId: string | undefined;
  /** Organization refs belonging strictly to `reader`, never to a mismatched account. */
  organizations: readonly import("./response-values.ts").OrganizationProfileRef[] | undefined;
};

/**
 * Derive consistent `SubjectProfilesBridge` inputs when `menuAccount` (the live
 * browser cookie identity) and `account` / `session` (an open Page paused after
 * an account switch or sign-out) diverge.
 */
export function resolveProfileBridgeScope({
  accountPrincipal,
  menuAccount,
  sessionPageId,
  sessionPrincipal,
  sessionSharingAvailable,
}: {
  accountPrincipal: string | null | undefined;
  menuAccount: import("./AccountMenu.tsx").MenuAccount | null;
  sessionPageId: string | null | undefined;
  sessionPrincipal: string | null | undefined;
  sessionSharingAvailable: boolean;
}): ProfileBridgeScope {
  const reader = menuAccount?.principal ?? null;
  if (!reader) return { reader: null, pageId: undefined, organizations: undefined };
  const pageId =
    sessionPageId &&
    sessionSharingAvailable &&
    sessionPrincipal === reader &&
    accountPrincipal === reader
      ? sessionPageId
      : undefined;
  return {
    reader,
    pageId,
    organizations: menuAccount?.organizationRefs,
  };
}

/** Overlay live synced user and organization profiles onto the session's account menu snapshot. */
export function liveAccountMenu(
  account: import("./AccountMenu.tsx").MenuAccount | null,
  profiles: SubjectProfiles | null,
): import("./AccountMenu.tsx").MenuAccount | null {
  if (!account || !profiles) return account;
  let next = account;
  const self = ownProfileEntry(profiles.users, account.principal);
  if (self) {
    const displayName = self.displayName?.trim() || undefined;
    const picture = self.pictureUrl ?? undefined;
    if (displayName !== next.displayName || picture !== next.picture)
      next = { ...next, displayName, picture };
  }
  const orgs = profiles.organizations;
  if (orgs && account.organizationRefs?.length) {
    const aligned = account.organizations?.length === account.organizationRefs.length;
    let synced = false;
    const names = account.organizationRefs.flatMap((ref, i) => {
      const live = ownProfileEntry(orgs, ref.id);
      if (!live) return aligned && account.organizations?.[i] ? [account.organizations[i]] : [];
      synced = true;
      const name = live.displayName?.trim();
      return !live.removed && name && name !== ref.id && !name.includes("@") ? [name] : [];
    });
    if (synced) next = { ...next, organizations: names.length ? names : undefined };
  }
  return next;
}

export function subjectProfile(
  profiles: SubjectProfiles | null | undefined,
  principal: string | null | undefined,
  actor?: unknown,
): SubjectProfile | undefined {
  if (!profiles || !principal) return undefined;
  if (actor === undefined) return ownProfileEntry(profiles.users, principal);
  const id = normalizeReadAgentId(actor);
  return subjectAgentProfile(profiles, principal, id);
}

export function subjectPictureUrl(
  profiles: SubjectProfiles | null | undefined,
  principal: string | null | undefined,
  actor?: unknown,
): string | null {
  return subjectProfile(profiles, principal, actor)?.pictureUrl ?? null;
}

export function subjectDisplayName(
  profiles: SubjectProfiles | null,
  principal: string | null | undefined,
  actor?: unknown,
): string {
  const person = ownProfileEntry(profiles?.users, principal)?.displayName?.trim();
  if (actor === undefined) return person || "Collaborator";
  const id = normalizeReadAgentId(actor);
  const agent = subjectAgentProfile(profiles, principal, id)?.displayName?.trim();
  return person ? `${agent || "Agent"} · ${person}` : agent || "Agent";
}

/** Restrict `profiles` to only `principal`'s own user profile (no other Page users or agents). */
export function selfOnlyProfiles(
  profiles: SubjectProfiles | null | undefined,
  principal: string | null | undefined,
): SubjectProfiles | null {
  const self = ownProfileEntry(profiles?.users, principal);
  return self && principal ? { users: { [principal]: self }, agents: {} } : null;
}

/** Display label for an agent (verified or unverified), never falling back to "Collaborator". */
export function agentSubjectDisplayName(
  profiles: SubjectProfiles | null,
  principal: string | null | undefined,
  actor?: unknown,
): string {
  return subjectDisplayName(profiles, principal, actor ?? null);
}
