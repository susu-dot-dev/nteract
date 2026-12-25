import { createElement, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { BehaviorSubject } from "rxjs";
import {
  EMPTY_SUBJECT_PROFILES,
  PROFILE_GRANT_BATCH,
  ProfileSyncClient,
  type ProfileGrantScope,
  type ProfileSyncClientOptions,
  type ProfileTargets,
} from "./profile-sync-client.ts";
import {
  readProfiles,
  type OrganizationProfileRef,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";
import {
  actorPairKey,
  agentSubjectDisplayName,
  liveAccountMenu,
  selfOnlyProfiles,
  subjectDisplayName,
  subjectPictureUrl,
  subjectProfile,
  subjectTargets,
  type SubjectAuthor,
} from "./subject-profile-display.ts";

export {
  EMPTY_SUBJECT_PROFILES,
  ProfileSyncClient,
  actorPairKey,
  agentSubjectDisplayName,
  liveAccountMenu,
  readProfiles,
  selfOnlyProfiles,
  subjectDisplayName,
  subjectPictureUrl,
  subjectProfile,
  subjectTargets,
  type ProfileGrantScope,
  type ProfileSyncClientOptions,
  type SubjectAuthor,
  type SubjectProfile,
  type SubjectProfiles,
};
export type SubjectUserProfile = SubjectProfile;
export type SubjectAgentProfile = SubjectProfile;

export type UseSubjectProfilesOptions = Partial<
  Pick<
    ProfileSyncClientOptions,
    "fetch" | "createSocket" | "store" | "now" | "includeSelf" | "organizations" | "refreshSession"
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
    const {
      principals,
      actors,
      agents = [],
    } = JSON.parse(targets) as {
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

const EMPTY_TARGETS_LIST: ProfileTargets = Object.freeze({
  principals: Object.freeze([]),
  actors: Object.freeze([]),
});

function sameScope(a: ProfileGrantScope | null, b: ProfileGrantScope | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "inbox" || (b.kind === "page" && a.pageId === b.pageId);
}

/** StrictMode-safe React bridge over one `ProfileSyncClient` instance. */
class PageProfilesBridge {
  #scope: ProfileGrantScope | null;
  readonly #reader: string;
  readonly #options: UseSubjectProfilesOptions | undefined;
  readonly #value = new BehaviorSubject<SubjectProfiles | null>(null);
  #client: ProfileSyncClient | null = null;
  #unsubscribeClient: (() => void) | null = null;
  #targets: ProfileTargets = EMPTY_TARGETS_LIST;
  #targetsKey = "";
  #organizations: readonly OrganizationProfileRef[] | undefined;

  constructor(pageId: string | undefined, reader: string, options?: UseSubjectProfilesOptions) {
    this.#scope = pageId ? { kind: "page", pageId } : null;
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
      grantScope: this.#scope,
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
    client.start();
    return () => {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      if (this.#client === client) this.#client = null;
      client.stop();
      this.#value.next(null);
    };
  }

  setPage(pageId: string | undefined): void {
    this.setScope(pageId ? { kind: "page", pageId } : null);
  }

  setScope(scope: ProfileGrantScope | null): void {
    if (sameScope(this.#scope, scope)) return;
    this.#scope = scope;
    this.#targetsKey = "";
    this.#targets = EMPTY_TARGETS_LIST;
    this.#client?.setScope(scope);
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

/** Live synced self + organization profiles for non-Page routes (Home, Inbox, Projects). */
export function useAccountProfiles(
  reader: string | undefined,
  organizations?: readonly OrganizationProfileRef[],
  options?: UseSubjectProfilesOptions,
): SubjectProfiles | null {
  const fetchOpt = options?.fetch;
  const createSocketOpt = options?.createSocket;
  const storeOpt = options?.store;
  const nowOpt = options?.now;
  const bridge = useMemo(
    () =>
      reader
        ? new PageProfilesBridge(undefined, reader, {
            includeSelf: true,
            ...(fetchOpt && { fetch: fetchOpt }),
            ...(createSocketOpt && { createSocket: createSocketOpt }),
            ...(storeOpt !== undefined && { store: storeOpt }),
            ...(nowOpt && { now: nowOpt }),
          })
        : null,
    [reader, fetchOpt, createSocketOpt, storeOpt, nowOpt],
  );
  useEffect(() => bridge?.setOrganizations(organizations), [bridge, organizations]);
  useEffect(() => bridge?.start(), [bridge]);
  const subscribe = useCallback(
    (listener: () => void) => bridge?.subscribe(listener) ?? (() => {}),
    [bridge],
  );
  const snapshot = useCallback(() => bridge?.snapshot() ?? null, [bridge]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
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
  useEffect(() => bridge?.setTargets(targets), [bridge, targets]);
  useEffect(() => bridge?.setOrganizations(organizationsOpt), [bridge, organizationsOpt]);
  useEffect(() => bridge?.start(), [bridge]);
  const subscribe = useCallback(
    (listener: () => void) => bridge?.subscribe(listener) ?? (() => {}),
    [bridge],
  );
  const snapshot = useCallback(() => bridge?.snapshot() ?? null, [bridge]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Unified zero-WASM profile bridge for Page, Inbox, and Home/Shell routes.
 * Keeps one reader-scoped `ProfileSyncClient` (and its shard WebSocket +
 * IndexedDB store) alive across Home ↔ Inbox ↔ Page navigation while
 * resetting Page/Inbox grants cleanly on every scope change.
 */
export function SubjectProfilesBridge({
  pageId,
  inbox = false,
  reader,
  session,
  threads,
  extraAuthors,
  inboxAuthors,
  organizations,
  refreshSession,
  options,
  onProfiles,
}: {
  pageId?: string;
  inbox?: boolean;
  reader: string;
  session: ProfileSession | null;
  threads: readonly {
    messages: readonly { deletedAt?: unknown; author?: SubjectAuthor | null }[];
  }[];
  extraAuthors?: readonly (SubjectAuthor | null | undefined)[];
  inboxAuthors?: readonly (SubjectAuthor | null | undefined)[];
  organizations?: readonly OrganizationProfileRef[];
  /** Must be stable: a new function starts a new client. */
  refreshSession?: ProfileSyncClientOptions["refreshSession"];
  options?: UseSubjectProfilesOptions;
  onProfiles: (
    value: {
      pageId: string | undefined;
      scope: ProfileGrantScope | null;
      reader: string;
      session: ProfileSession | null;
      profiles: SubjectProfiles;
    } | null,
  ) => void;
}): null {
  const scope = useMemo<ProfileGrantScope | null>(
    () => (pageId ? { kind: "page", pageId } : inbox ? { kind: "inbox" } : null),
    [pageId, inbox],
  );
  const scopeKey = scope ? (scope.kind === "page" ? `page:${scope.pageId}` : "inbox") : "";
  const sessionAuthors = useSessionSubjectAuthors(pageId ? session : null);
  const targets = useMemo(
    () =>
      subjectTargets(
        pageId
          ? [
              ...threads.flatMap((thread) =>
                thread.messages
                  .filter((message) => !message.deletedAt)
                  .map((message) => message.author),
              ),
              ...sessionAuthors,
              ...(extraAuthors ?? []),
            ]
          : inbox
            ? (inboxAuthors ?? [])
            : [],
      ),
    [pageId, inbox, threads, sessionAuthors, extraAuthors, inboxAuthors],
  );
  const fetchOpt = options?.fetch;
  const createSocketOpt = options?.createSocket;
  const storeOpt = options?.store;
  const nowOpt = options?.now;
  const bridge = useMemo(
    () =>
      new PageProfilesBridge(undefined, reader, {
        includeSelf: true,
        ...(fetchOpt && { fetch: fetchOpt }),
        ...(createSocketOpt && { createSocket: createSocketOpt }),
        ...(storeOpt !== undefined && { store: storeOpt }),
        ...(nowOpt && { now: nowOpt }),
        ...(refreshSession && { refreshSession }),
      }),
    [reader, fetchOpt, createSocketOpt, storeOpt, nowOpt, refreshSession],
  );
  useEffect(() => bridge.setScope(scope), [bridge, scope]);
  useEffect(() => bridge.setTargets(targets), [bridge, scopeKey, targets]);
  useEffect(() => bridge.setOrganizations(organizations), [bridge, organizations]);
  useEffect(() => bridge.start(), [bridge]);
  const subscribe = useCallback((listener: () => void) => bridge.subscribe(listener), [bridge]);
  const snapshot = useCallback(() => bridge.snapshot(), [bridge]);
  const profiles = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    const current = bridge.snapshot();
    onProfiles(
      current
        ? { pageId, scope, reader, session: pageId ? session : null, profiles: current }
        : null,
    );
  }, [bridge, pageId, scope, reader, session, profiles, onProfiles]);
  useEffect(() => () => onProfiles(null), [onProfiles]);
  return null;
}

/** Page profile bridge subscribing to Page authors, self, organizations, and optional panel authors (e.g. SourcesPanel). */
export function PageSubjectProfiles({
  pageId,
  reader,
  session,
  threads,
  extraAuthors,
  organizations,
  onProfiles,
}: {
  pageId: string;
  reader: string;
  session: ProfileSession | null;
  threads: readonly {
    messages: readonly { deletedAt?: unknown; author?: SubjectAuthor | null }[];
  }[];
  extraAuthors?: readonly (SubjectAuthor | null | undefined)[];
  organizations?: readonly OrganizationProfileRef[];
  onProfiles: (
    value: {
      pageId: string;
      reader: string;
      session: ProfileSession | null;
      profiles: SubjectProfiles;
    } | null,
  ) => void;
}) {
  const handleProfiles = useCallback(
    (
      value: {
        pageId: string | undefined;
        reader: string;
        session: ProfileSession | null;
        profiles: SubjectProfiles;
      } | null,
    ) => {
      onProfiles(value && value.pageId ? { ...value, pageId: value.pageId } : null);
    },
    [onProfiles],
  );
  return createElement(SubjectProfilesBridge, {
    pageId,
    reader,
    session,
    threads,
    extraAuthors,
    organizations,
    onProfiles: handleProfiles,
  });
}
