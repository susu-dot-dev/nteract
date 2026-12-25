import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { BehaviorSubject } from "rxjs";
import { normalizeReadAgentId } from "../model/agent-id.ts";
import { isAgentAuthor } from "../model/comment-actor.ts";
import { agentPictureKey, agentProfileLabel, agentProfileSlug } from "../shared/agent-avatars.ts";
import {
  EMPTY_SUBJECT_PROFILES,
  PROFILE_GRANT_BATCH,
  ProfileSyncClient,
  actorPairKey,
  compareActorRefs,
  type ProfileSyncClientOptions,
  type ProfileTargets,
} from "./profile-sync-client.ts";
import {
  readProfiles,
  subjectAgentProfile,
  type OrganizationProfileRef,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";

export {
  EMPTY_SUBJECT_PROFILES,
  ProfileSyncClient,
  actorPairKey,
  readProfiles,
  type ProfileSyncClientOptions,
  type SubjectProfile,
  type SubjectProfiles,
};
export type SubjectUserProfile = SubjectProfile;
export type SubjectAgentProfile = SubjectProfile;
export type SubjectAuthor = {
  principal?: string;
  driver?: string;
  actor?: { id?: unknown } | null;
  agent?: { name?: unknown } | null;
};

export type UseSubjectProfilesOptions = Partial<
  Pick<
    ProfileSyncClientOptions,
    "fetch" | "createSocket" | "store" | "now" | "includeSelf" | "organizations"
  >
>;

type ProfileSession = Pick<
  import("./session.ts").PageSession,
  | "watchPresence"
  | "peers"
  | "agentPresence"
  | "agentProgress"
  | "threadActivity"
  | "commentTypingPeers"
  | "actorProfiles"
  | "attestedChanges"
  | "changeIdentities"
>;

/** Only host-authenticated identity references, never their display snapshots. */
export function sessionSubjectTargets(session: ProfileSession | null): string {
  if (!session) return subjectTargets([]);
  const authors: SubjectAuthor[] = [];
  for (const [, peer] of session.peers) {
    const profile = peer.profile as { principal?: unknown } | null | undefined;
    if (typeof profile?.principal === "string") authors.push({ principal: profile.principal });
  }
  for (const item of [
    ...session.agentPresence.values(),
    ...session.agentProgress.values(),
    ...session.threadActivity.values(),
  ])
    authors.push({
      principal: item.principal,
      driver: item.driver,
      actor: { id: item.actor },
      ...(item.agent ? { agent: { name: item.agent } } : {}),
    });
  for (const item of session.commentTypingPeers.values())
    authors.push({ principal: item.profile.principal });
  for (const actor of new Set(session.attestedChanges.values())) {
    const profile = session.actorProfiles.get(actor);
    if (profile) authors.push({ principal: profile.principal });
  }
  for (const identity of session.changeIdentities.values())
    authors.push({
      principal: identity.principal,
      actor: { id: typeof identity.actor === "string" ? identity.actor : identity.actor?.id },
    });
  return subjectTargets(authors);
}

/** A primitive snapshot keeps cursor motion from invalidating the Page tree. */
export function useSessionSubjectAuthors(session: ProfileSession | null): SubjectAuthor[] {
  const subscribe = useCallback(
    (listener: () => void) => session?.watchPresence(listener) ?? (() => {}),
    [session],
  );
  const snapshot = useCallback(() => sessionSubjectTargets(session), [session]);
  const targets = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => {
    const { principals, actors, agents = [] } = JSON.parse(targets) as {
      principals: string[];
      actors: Array<{ principal: string; actorId: string }>;
      agents?: Array<{ principal: string; agent: string }>;
    };
    return [
      ...principals.map((principal) => ({ principal })),
      ...actors.map(({ principal, actorId }) => ({ principal, actor: { id: actorId } })),
      ...agents.map(({ principal, agent }) => ({
        principal,
        driver: "Agent",
        agent: { name: agent },
      })),
    ];
  }, [targets]);
}

export const SUBJECT_PROFILE_BATCH = PROFILE_GRANT_BATCH;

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

export function subjectTargets(authors: readonly (SubjectAuthor | null | undefined)[]) {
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
  const sortedAgents = [...agents.values()].sort(
    (a, b) =>
      (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
      (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0),
  );
  return JSON.stringify({
    principals: [...principals].sort(),
    actors: [...actors.values()].sort(compareActorRefs),
    ...(sortedAgents.length > 0 && { agents: sortedAgents }),
  });
}

const EMPTY_TARGETS_LIST: ProfileTargets = Object.freeze({
  principals: Object.freeze([]),
  actors: Object.freeze([]),
});

/** StrictMode-safe React bridge over one `ProfileSyncClient` instance. */
class PageProfilesBridge {
  readonly #pageId: string;
  readonly #reader: string;
  readonly #options: UseSubjectProfilesOptions | undefined;
  readonly #value = new BehaviorSubject<SubjectProfiles | null>(null);
  #client: ProfileSyncClient | null = null;
  #unsubscribeClient: (() => void) | null = null;
  #targets: ProfileTargets = EMPTY_TARGETS_LIST;
  #targetsKey = "";
  #organizations: readonly OrganizationProfileRef[] | undefined;

  constructor(pageId: string, reader: string, options?: UseSubjectProfilesOptions) {
    this.#pageId = pageId;
    this.#reader = reader;
    this.#options = options;
    this.#organizations = options?.organizations;
  }

  snapshot = (): SubjectProfiles | null => this.#value.value;

  subscribe = (listener: () => void): (() => void) => {
    const subscription = this.#value.subscribe(listener);
    return () => subscription.unsubscribe();
  };

  start(): () => void {
    const client = new ProfileSyncClient({
      pageId: this.#pageId,
      readerPrincipal: this.#reader,
      ...this.#options,
      ...(this.#organizations && { organizations: this.#organizations }),
    });
    this.#client = client;
    this.#unsubscribeClient = client.subscribe((profiles) => {
      if (this.#client !== client) return;
      this.#value.next(profiles);
    });
    if (
      this.#targets.principals.length > 0 ||
      this.#targets.actors.length > 0 ||
      (this.#targets.agents?.length ?? 0) > 0
    ) {
      client.setTargets(this.#targets);
    }
    return () => {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      if (this.#client === client) this.#client = null;
      client.close();
      this.#value.next(null);
    };
  }

  setTargets(targetsJson: string): void {
    if (this.#targetsKey === targetsJson) return;
    this.#targetsKey = targetsJson;
    this.#targets = JSON.parse(targetsJson) as ProfileTargets;
    this.#client?.setTargets(this.#targets);
  }

  setOrganizations(organizations: readonly OrganizationProfileRef[] | undefined): void {
    this.#organizations = organizations;
    this.#client?.setOrganizations(organizations);
  }
}

/** The open Page and authenticated reader own every grant and synced profile. */
export function useSubjectProfiles(
  pageId: string | undefined,
  reader: string | undefined,
  authors: readonly (SubjectAuthor | null | undefined)[],
  options?: UseSubjectProfilesOptions,
): SubjectProfiles | null {
  const targets = useMemo(() => subjectTargets(authors), [authors]);
  const fetchOpt = options?.fetch;
  const createSocketOpt = options?.createSocket;
  const storeOpt = options?.store;
  const nowOpt = options?.now;
  const includeSelfOpt = options?.includeSelf;
  const organizationsOpt = options?.organizations;
  const bridge = useMemo(
    () =>
      pageId && reader
        ? new PageProfilesBridge(pageId, reader, {
            ...(fetchOpt && { fetch: fetchOpt }),
            ...(createSocketOpt && { createSocket: createSocketOpt }),
            ...(storeOpt !== undefined && { store: storeOpt }),
            ...(nowOpt && { now: nowOpt }),
            ...(includeSelfOpt && { includeSelf: includeSelfOpt }),
          })
        : null,
    [pageId, reader, fetchOpt, createSocketOpt, storeOpt, nowOpt, includeSelfOpt],
  );
  useEffect(() => bridge?.start(), [bridge]);
  useEffect(() => bridge?.setTargets(targets), [bridge, targets]);
  useEffect(() => bridge?.setOrganizations(organizationsOpt), [bridge, organizationsOpt]);
  const subscribe = useCallback(
    (listener: () => void) => bridge?.subscribe(listener) ?? (() => {}),
    [bridge],
  );
  const snapshot = useCallback(() => bridge?.snapshot() ?? null, [bridge]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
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

/** Lazy-loaded bridge mounted from page-editor.ts so the home route never bundles profile loading. */
export function PageSubjectProfiles({
  pageId,
  reader,
  session,
  threads,
  organizations,
  onProfiles,
}: {
  pageId: string;
  reader: string;
  session: ProfileSession | null;
  threads: readonly {
    messages: readonly { deletedAt?: unknown; author?: SubjectAuthor | null }[];
  }[];
  organizations?: readonly OrganizationProfileRef[];
  onProfiles: (
    value: {
      pageId: string;
      reader: string;
      session: ProfileSession | null;
      profiles: SubjectProfiles;
    } | null,
  ) => void;
}): null {
  const sessionAuthors = useSessionSubjectAuthors(session);
  const authors = useMemo(
    () => [
      ...threads.flatMap((thread) =>
        thread.messages.filter((message) => !message.deletedAt).map((message) => message.author),
      ),
      ...sessionAuthors,
    ],
    [threads, sessionAuthors],
  );
  const profiles = useSubjectProfiles(pageId, reader, authors, {
    includeSelf: true,
    organizations,
  });
  useEffect(() => {
    onProfiles(profiles ? { pageId, reader, session, profiles } : null);
  }, [pageId, reader, session, profiles, onProfiles]);
  useEffect(() => () => onProfiles(null), [onProfiles]);
  return null;
}
