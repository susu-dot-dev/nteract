import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { normalizeReadAgentId } from "../model/agent-id.ts";
import { readProfiles, type SubjectProfile, type SubjectProfiles } from "./response-values.ts";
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
  const agent = id ? profiles?.agents[id]?.displayName?.trim() : null;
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

/** The open Page and the authenticated reader own every request and result. */
export function useSubjectProfiles(
  pageId: string | undefined,
  reader: string | undefined,
  authors: readonly (SubjectAuthor | null | undefined)[],
  session?: ProfileInvalidationSession | null,
) {
  const targets = useMemo(() => subjectTargets(authors), [authors]);
  const sessionScope = useMemo(() => ({ pageId, reader, session }), [pageId, reader, session]);
  const [result, setResult] = useState<({ scope: typeof sessionScope } & SubjectProfiles) | null>(
    null,
  );
  useEffect(() => {
    if (!pageId || !reader) return;
    const { principals, actors } = JSON.parse(targets) as {
      principals: string[];
      actors: Array<{ principal: string; actorId: string }>;
    };
    if (!principals.length && !actors.length) return;
    const controller = new AbortController();
    let users: SubjectProfiles["users"] = Object.create(null);
    let agents: SubjectProfiles["agents"] = Object.create(null);
    let offset = 0;
    let state: ProfileRefreshState = "waiting";
    const current = () =>
      !controller.signal.aborted &&
      (!session ||
        (session.pageId === pageId &&
          session.identity?.principal === reader &&
          sharingAvailable(session)));
    function reset() {
      offset = 0;
      users = Object.create(null);
      agents = Object.create(null);
    }
    function stopListening() {
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
    }
    async function load() {
      while (offset < Math.max(principals.length, actors.length)) {
        const answer = await request(`/api/pages/${encodeURIComponent(pageId!)}/subject-profiles`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            principals: principals.slice(offset, offset + SUBJECT_PROFILE_BATCH),
            actors: actors.slice(offset, offset + SUBJECT_PROFILE_BATCH),
          }),
          signal: controller.signal,
        });
        if (!current()) {
          if (!controller.signal.aborted) {
            reset();
            state = "waiting";
          }
          return;
        }
        if (state === "loading-dirty") break;
        const profiles = readProfiles(answer);
        Object.assign(users, profiles.users);
        Object.assign(agents, profiles.agents);
        offset += SUBJECT_PROFILE_BATCH;
      }
      if (current()) {
        const previous = state;
        state = profileRefreshStep(state, "success");
        if (previous === "loading-dirty") {
          reset();
          void load().catch(failed);
          return;
        }
        setResult({ scope: sessionScope, users, agents });
      } else if (!controller.signal.aborted) {
        reset();
        state = "waiting";
      }
    }
    function failed(error: unknown) {
      if (!current()) {
        if (!controller.signal.aborted) {
          reset();
          state = "waiting";
        }
        return;
      }
      const previous = state;
      const unanswered = isUnansweredFailure(error);
      state = profileRefreshStep(state, unanswered ? "unanswered" : "refused");
      if (previous === "loading-dirty") {
        reset();
        void load().catch(failed);
      } else if (state === "waiting") {
        window.addEventListener("online", resume);
        window.addEventListener("focus", resume);
      } else {
        setResult(null);
      }
    }
    function resume() {
      if (state !== "waiting" || !current()) return;
      state = profileRefreshStep(state, "retry");
      stopListening();
      void load().catch(failed);
    }
    function invalidate() {
      if (!current()) return;
      const previous = state;
      state = profileRefreshStep(state, "invalidated");
      if (previous === "loading" || previous === "loading-dirty") return;
      stopListening();
      reset();
      void load().catch(failed);
    }
    const unwatch = session?.watchSubjectProfiles(invalidate);
    resume();
    return () => {
      state = profileRefreshStep(state, "stop");
      controller.abort();
      stopListening();
      unwatch?.();
    };
  }, [pageId, reader, targets, session, sessionScope]);
  return result?.scope === sessionScope &&
    (!session ||
      (session.pageId === pageId &&
        session.identity?.principal === reader &&
        sharingAvailable(session)))
    ? result
    : null;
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
  onProfiles: (value: { pageId: string; reader: string; profiles: SubjectProfiles } | null) => void;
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
    onProfiles(profiles ? { pageId, reader, profiles } : null);
  }, [pageId, reader, profiles, onProfiles]);
  useEffect(() => () => onProfiles(null), [onProfiles]);
  return null;
}
