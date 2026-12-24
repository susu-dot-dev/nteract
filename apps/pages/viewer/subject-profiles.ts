import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { BehaviorSubject, Subscription, fromEvent } from "rxjs";
import { normalizeReadAgentId } from "../model/agent-id.ts";
import {
  isResponseObject,
  readProfiles,
  subjectAgentProfile,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";
import {
  profileDevice,
  type ProfileDeviceCacheLike,
  type ProfileDeviceProfiles,
} from "./profile-device-cache.ts";
import { isUnansweredFailure, request } from "./request.ts";
import { sharingAvailable } from "./sharing-access.ts";
import { profileRefreshStep, type ProfileRefreshState } from "./subject-profile-refresh-machine.ts";

export { readProfiles, type SubjectProfile, type SubjectProfiles };
export type SubjectAuthor = { principal?: string; actor?: { id?: unknown } | null };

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
export type ProfileInvalidationSession = Pick<
  import("./session.ts").PageSession,
  | "pageId"
  | "identity"
  | "access"
  | "alive"
  | "authRequired"
  | "accessDenied"
  | "accessReloadRequired"
  | "localPage"
  | "watchSubjectProfiles"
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
    authors.push({ principal: item.principal, actor: { id: item.actor } });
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
    const { principals, actors } = JSON.parse(targets) as {
      principals: string[];
      actors: Array<{ principal: string; actorId: string }>;
    };
    return [
      ...principals.map((principal) => ({ principal })),
      ...actors.map(({ principal, actorId }) => ({ principal, actor: { id: actorId } })),
    ];
  }, [targets]);
}

export const SUBJECT_PROFILE_BATCH = 50;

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

const compareActorRefs = (
  a: { principal: string; actorId: string },
  b: { principal: string; actorId: string },
): number =>
  a.principal < b.principal
    ? -1
    : a.principal > b.principal
      ? 1
      : a.actorId < b.actorId
        ? -1
        : a.actorId > b.actorId
          ? 1
          : 0;

export function subjectTargets(authors: readonly (SubjectAuthor | null | undefined)[]) {
  const principals = new Set<string>();
  const actors = new Map<string, { principal: string; actorId: string }>();
  for (const author of authors) {
    if (!author?.principal) continue;
    principals.add(author.principal);
    const actorId = normalizeReadAgentId(author.actor?.id);
    if (actorId)
      actors.set(JSON.stringify([author.principal, actorId]), {
        principal: author.principal,
        actorId,
      });
  }
  return JSON.stringify({
    principals: [...principals].sort(),
    actors: [...actors.values()].sort(compareActorRefs),
  });
}

type ProfileTargets = {
  principals: string[];
  actors: Array<{ principal: string; actorId: string }>;
};
const EMPTY_TARGETS = subjectTargets([]);
const pairKey = (principal: string, actorId: string) => JSON.stringify([principal, actorId]);

function toSubjectProfiles(cached: ProfileDeviceProfiles): SubjectProfiles {
  const users: SubjectProfiles["users"] = Object.create(null);
  const agentPairs: NonNullable<SubjectProfiles["agentPairs"]> = Object.create(null);
  for (const { principal, profile } of cached.users) users[principal] = profile;
  for (const { principal, actorId, profile } of cached.agents)
    agentPairs[pairKey(principal, actorId)] = profile;
  return { users, agents: Object.create(null), agentPairs };
}

function toCachedProfiles(
  users: SubjectProfiles["users"],
  agentPairs: Record<string, SubjectProfile>,
): ProfileDeviceProfiles {
  const cachedUsers: ProfileDeviceProfiles["users"] = [];
  const cachedAgents: ProfileDeviceProfiles["agents"] = [];
  for (const [principal, profile] of Object.entries(users)) {
    if (typeof profile.revision === "number")
      cachedUsers.push({ principal, profile: { ...profile, revision: profile.revision } });
  }
  for (const [key, profile] of Object.entries(agentPairs)) {
    if (typeof profile.revision !== "number") continue;
    const [principal, actorId] = JSON.parse(key) as [string, string];
    cachedAgents.push({ principal, actorId, profile: { ...profile, revision: profile.revision } });
  }
  return { users: cachedUsers, agents: cachedAgents };
}

/** Reactive profile store for one Page/reader lookup, backed by the device cache. */
class PageProfiles {
  readonly pageId: string;
  readonly reader: string;
  readonly session: ProfileInvalidationSession | null | undefined;
  private readonly cache: ProfileDeviceCacheLike;
  private readonly value = new BehaviorSubject<SubjectProfiles | null>(null);
  private subscriptions = new Subscription();
  private controller: AbortController | null = null;
  private state: ProfileRefreshState = "stopped";
  private targets = EMPTY_TARGETS;
  private generation = 0;
  private offset = 0;
  private pendingUsers: SubjectProfiles["users"] = Object.create(null);
  private pendingAgentPairs: NonNullable<SubjectProfiles["agentPairs"]> = Object.create(null);
  private serverAnswered = false;
  private refused = false;

  constructor(
    pageId: string,
    reader: string,
    session: ProfileInvalidationSession | null | undefined,
    cache: ProfileDeviceCacheLike,
  ) {
    this.pageId = pageId;
    this.reader = reader;
    this.session = session;
    this.cache = cache;
  }

  private current(generation = this.generation) {
    return (
      generation === this.generation &&
      this.controller !== null &&
      (!this.session ||
        (this.session.pageId === this.pageId &&
          this.session.identity?.principal === this.reader &&
          sharingAvailable(this.session)))
    );
  }

  private resetProgress() {
    this.offset = 0;
    this.pendingUsers = Object.create(null);
    this.pendingAgentPairs = Object.create(null);
  }

  private parkIfStillMounted(generation: number) {
    if (generation === this.generation && this.controller && !this.controller.signal.aborted) {
      this.resetProgress();
      this.state = "waiting";
    }
  }

  snapshot = () => (this.current() ? this.value.value : null);
  subscribe = (listener: () => void) => {
    const subscription = this.value.subscribe(listener);
    return () => subscription.unsubscribe();
  };

  start() {
    this.generation++;
    const generation = this.generation;
    this.controller = new AbortController();
    this.state = "waiting";
    this.serverAnswered = false;
    this.refused = false;
    this.resetProgress();
    this.subscriptions = new Subscription();
    this.subscriptions.add(
      fromEvent(window, "online").subscribe(() => {
        if (this.state === "waiting") this.retry();
        else this.invalidate();
      }),
    );
    this.subscriptions.add(fromEvent(window, "focus").subscribe(() => this.retry()));
    const unwatch = this.session?.watchSubjectProfiles(() => this.invalidate());
    if (unwatch) this.subscriptions.add(unwatch);
    void this.hydrate(generation);
    if (this.targets !== EMPTY_TARGETS) this.invalidate();
    return () => {
      this.generation++;
      this.state = profileRefreshStep(this.state, "stop");
      this.controller?.abort();
      this.controller = null;
      this.subscriptions.unsubscribe();
      this.resetProgress();
      this.value.next(null);
    };
  }

  setTargets(targets: string) {
    if (this.targets === targets) return;
    this.targets = targets;
    if (targets === EMPTY_TARGETS) return;
    this.invalidate();
  }

  private async hydrate(generation: number) {
    const cached = await this.cache.read(this.reader, this.pageId);
    if (!cached || !this.current(generation) || this.serverAnswered || this.refused) return;
    if (!cached.users.length && !cached.agents.length) return;
    this.value.next(toSubjectProfiles(cached));
  }

  private retry() {
    if (this.state !== "waiting" || !this.current() || this.targets === EMPTY_TARGETS) return;
    this.state = profileRefreshStep(this.state, "retry");
    void this.load(this.generation);
  }

  private invalidate() {
    if (!this.current() || this.targets === EMPTY_TARGETS) return;
    const previous = this.state;
    this.state = profileRefreshStep(this.state, "invalidated");
    if (previous === "loading" || previous === "loading-dirty") return;
    this.resetProgress();
    void this.load(this.generation);
  }

  private async load(generation: number) {
    const { principals, actors } = JSON.parse(this.targets) as ProfileTargets;
    const total = Math.max(principals.length, actors.length);
    try {
      while (this.offset < total) {
        const requestedUsers = principals.slice(this.offset, this.offset + SUBJECT_PROFILE_BATCH);
        const requestedActors = actors.slice(this.offset, this.offset + SUBJECT_PROFILE_BATCH);
        const answer = await request(
          `/api/pages/${encodeURIComponent(this.pageId)}/subject-profiles`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              expectedPrincipal: this.reader,
              principals: requestedUsers,
              actors: requestedActors,
            }),
            signal: this.controller?.signal,
          },
        );
        if (!this.current(generation)) {
          this.parkIfStillMounted(generation);
          return;
        }
        if (
          !isResponseObject(answer) ||
          answer.readerPrincipal !== this.reader ||
          !Array.isArray(answer.admittedActors)
        )
          throw Object.assign(Error("Invalid Page profile response"), {
            code: "session_principal_mismatch",
            status: 403,
          });
        if (this.state === "loading-dirty") break;
        const profiles = readProfiles(answer);
        for (const principal of requestedUsers)
          if (profiles.users[principal]) this.pendingUsers[principal] = profiles.users[principal];
        const requested = new Set(
          requestedActors.map(({ principal, actorId }) => pairKey(principal, actorId)),
        );
        for (const admitted of answer.admittedActors) {
          if (
            !isResponseObject(admitted) ||
            typeof admitted.principal !== "string" ||
            typeof admitted.actorId !== "string"
          )
            continue;
          const key = pairKey(admitted.principal, admitted.actorId);
          if (requested.has(key) && profiles.agents[admitted.actorId])
            this.pendingAgentPairs[key] = profiles.agents[admitted.actorId];
        }
        this.offset += SUBJECT_PROFILE_BATCH;
      }
      if (!this.current(generation)) {
        this.parkIfStillMounted(generation);
        return;
      }
      const previous = this.state;
      this.state = profileRefreshStep(this.state, "success");
      if (previous === "loading-dirty") {
        this.resetProgress();
        void this.load(generation);
        return;
      }
      const users = this.pendingUsers;
      const agentPairs = this.pendingAgentPairs;
      this.resetProgress();
      this.serverAnswered = true;
      this.refused = false;
      this.value.next({ users, agents: Object.create(null), agentPairs });
      const cached = toCachedProfiles(users, agentPairs);
      if (cached.users.length || cached.agents.length)
        void this.cache.write(this.reader, this.pageId, cached);
    } catch (error) {
      if (!this.current(generation)) {
        this.parkIfStillMounted(generation);
        return;
      }
      const previous = this.state;
      const unanswered = isUnansweredFailure(error);
      this.state = profileRefreshStep(this.state, unanswered ? "unanswered" : "refused");
      if (!unanswered) {
        this.refused = true;
        this.resetProgress();
        this.value.next(null);
        this.state = "settled";
        void this.cache.clearPage(this.reader, this.pageId);
      } else if (previous === "loading-dirty") {
        this.resetProgress();
        void this.load(generation);
      }
    }
  }
}

/** The open Page and authenticated reader own every request and result. */
export function useSubjectProfiles(
  pageId: string | undefined,
  reader: string | undefined,
  authors: readonly (SubjectAuthor | null | undefined)[],
  session?: ProfileInvalidationSession | null,
  cache: ProfileDeviceCacheLike = profileDevice,
) {
  const targets = useMemo(() => subjectTargets(authors), [authors]);
  const store = useMemo(
    () => (pageId && reader ? new PageProfiles(pageId, reader, session, cache) : null),
    [pageId, reader, session, cache],
  );
  useEffect(() => store?.start(), [store]);
  useEffect(() => store?.setTargets(targets), [store, targets]);
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? (() => {}),
    [store],
  );
  const snapshot = useCallback(() => store?.snapshot() ?? null, [store]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Lazy-loaded bridge mounted from page-editor.ts so the home route never bundles profile loading. */
export function PageSubjectProfiles({
  pageId,
  reader,
  session,
  threads,
  onProfiles,
}: {
  pageId: string;
  reader: string;
  session: (ProfileSession & ProfileInvalidationSession) | null;
  threads: readonly {
    messages: readonly { deletedAt?: unknown; author?: SubjectAuthor | null }[];
  }[];
  onProfiles: (
    value: {
      pageId: string;
      reader: string;
      session: (ProfileSession & ProfileInvalidationSession) | null;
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
  const profiles = useSubjectProfiles(pageId, reader, authors, session);
  useEffect(() => {
    onProfiles(profiles ? { pageId, reader, session, profiles } : null);
  }, [pageId, reader, session, profiles, onProfiles]);
  useEffect(() => () => onProfiles(null), [onProfiles]);
  return null;
}
