import { normalizeReadAgentId } from "../model/agent-id.ts";
import { isAgentAuthor } from "../model/comment-actor.ts";
import { agentPictureKey, agentProfileLabel, agentProfileSlug } from "../shared/agent-avatars.ts";
import {
  subjectAgentProfile,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";

export type { SubjectProfile, SubjectProfiles };
export type SubjectAuthor = {
  principal?: string;
  driver?: string;
  actor?: { id?: unknown } | null;
  agent?: { name?: unknown } | null;
};

export const actorPairKey = (principal: string, actorId: string): string =>
  JSON.stringify([principal, actorId]);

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

/** Overlay live synced user and organization profiles onto the session's account menu snapshot. */
export function liveAccountMenu(
  account: import("./AccountMenu.tsx").MenuAccount | null,
  profiles: SubjectProfiles | null,
): import("./AccountMenu.tsx").MenuAccount | null {
  if (!account || !profiles) return account;
  let next = account;
  const self = profiles.users[account.principal];
  if (self) {
    const displayName = self.displayName?.trim() || "Collaborator";
    const picture = self.pictureUrl ?? undefined;
    if (displayName !== next.displayName || picture !== next.picture)
      next = { ...next, displayName, picture };
  }
  const orgs = profiles.organizations;
  if (orgs && account.organizationRefs?.length) {
    let synced = false;
    const names = account.organizationRefs.flatMap((ref, i) => {
      const live = orgs[ref.id];
      if (!live) return account.organizations?.[i] ? [account.organizations[i]] : [];
      synced = true;
      const name = live.displayName?.trim();
      return !live.removed && name ? [name] : [];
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
  if (actor === undefined) return profiles.users[principal];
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
  const person = principal ? profiles?.users[principal]?.displayName?.trim() : null;
  if (actor === undefined) return person || "Collaborator";
  const id = normalizeReadAgentId(actor);
  const agent = subjectAgentProfile(profiles, principal, id)?.displayName?.trim();
  return person ? `${agent || "Agent"} · ${person}` : agent || "Agent";
}

/** Display label for an agent (verified or unverified), never falling back to "Collaborator". */
export function agentSubjectDisplayName(
  profiles: SubjectProfiles | null,
  principal: string | null | undefined,
  actor?: unknown,
): string {
  return subjectDisplayName(profiles, principal, actor ?? null);
}
