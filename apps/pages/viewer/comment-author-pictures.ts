import { isResponseObject as isMap } from "./response-values.ts";
import { useEffect, useMemo, useState } from "react";
import { isAgentAuthor } from "../model/comment-actor.ts";
import {
  agentPictureKey,
  agentProfileLabel,
  agentProfileSlug,
  normalizeAgentAvatarPath,
} from "../shared/agent-avatars.ts";
import { request } from "./request.ts";
import { PROFILE_BATCH_SIZE as BATCH_SIZE } from "./profile-lookup-machine.ts";
import { runProfileLookup } from "./profile-lookup.ts";
import { mergeLiveProfiles } from "./profile-names.ts";

type CommentAuthorLike = {
  principal?: string;
  driver?: string;
  actor?: { id?: unknown } | null;
  agent?: { name?: unknown } | null;
};

type CommentThreadLike = {
  messages?: Array<{ deletedAt?: unknown; author?: CommentAuthorLike | null }>;
};

function visibleTargets(threads: CommentThreadLike[]) {
  const principals = new Set<string>();
  const agents = new Map<string, { principal: string; agent: string }>();
  const actors = new Map<string, { principal: string; actor: string }>();
  for (const thread of threads) {
    for (const { author, deletedAt } of thread.messages ?? []) {
      if (deletedAt || !author?.principal) continue;
      if (!isAgentAuthor(author)) {
        principals.add(author.principal);
        continue;
      }
      // An agent's owner (author.principal) is a person too: their live name
      // is "for <name>" in the byline (comment-thread-display.ts attribution,
      // the `person` field), whether or not the agent itself is verified, and
      // whether the owner is the reader or another account. The reader is a
      // principal like any other here: nothing else seeds its live name, so
      // it is requested the same way as every other author's.
      principals.add(author.principal);
      if (author.actor?.id && typeof author.actor.id === "string") {
        // Verified actor id: request profile by actor id.
        const key = `${author.principal}\0${author.actor.id}`;
        if (!actors.has(key))
          actors.set(key, { principal: author.principal, actor: author.actor.id });
      } else {
        const label = agentProfileLabel({
          agentName: author.agent?.name,
          driver: author.driver,
        });
        const slug = agentProfileSlug(label);
        const key = slug ? agentPictureKey(author.principal, slug) : null;
        if (slug && key && !agents.has(key))
          agents.set(key, { principal: author.principal, agent: slug });
      }
    }
  }
  const sortedPrincipals = [...principals].sort();
  const sortedAgents = [...agents.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pair]) => pair);
  const sortedActors = [...actors.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pair]) => pair);
  return JSON.stringify({
    principals: sortedPrincipals,
    agents: sortedAgents,
    actors: sortedActors,
  });
}

/**
 * The open Page and this reader own the lookup. Nothing is stored in the
 * replica. The returned map is keyed by `agentPictureKey` only: an
 * unverified agent's registered avatar (Pages' own D1 data,
 * worker/agent-profiles.ts). A person's and a verified agent's live picture
 * come through `profiles` in the same response, fed into the
 * `profile-names.ts` store (`mergeLiveProfiles`) and read from there by
 * `profile-picture.ts`'s `useLivePicture`.
 */
export function useCommentAuthorPictures(
  pageId: string | undefined,
  reader: string | undefined,
  threads: CommentThreadLike[],
) {
  const targets = useMemo(
    () =>
      pageId && reader ? visibleTargets(threads) : '{"principals":[],"agents":[],"actors":[]}',
    [pageId, reader, threads],
  );
  const [result, setResult] = useState(
    null as { pageId: string; reader: string; pictures: Map<string, string> } | null,
  );
  useEffect(() => {
    setResult(null);
    const empty = '{"principals":[],"agents":[],"actors":[]}';
    if (!pageId || !reader || targets === empty) return;
    const endpoint = `/api/pages/${encodeURIComponent(pageId)}/comment-author-pictures`;
    const scope = { pageId, reader };
    const { principals, agents, actors } = JSON.parse(targets) as {
      principals: string[];
      agents: Array<{ principal: string; agent: string }>;
      actors: Array<{ principal: string; actor: string }>;
    };
    const pictures = new Map<string, string>();
    // One lookup per Page and reader (profile-lookup-machine.ts): each batch
    // sends up to 50 of each subject kind, and a partial answer (the identity
    // provider was slow) re-asks that batch a bounded number of times, so a
    // late person or agent still resolves without a new comment.
    const merge = (response: unknown, batch: number) => {
      // A person's and a verified agent's pictures come through `profiles`
      // (the live identity-provider overlay). `pictures` carries only an
      // unverified agent's registered D1 avatar.
      if (isMap(response) && isMap(response.agentPictures)) {
        const from = batch * BATCH_SIZE;
        for (const pair of agents.slice(from, from + BATCH_SIZE)) {
          const key = agentPictureKey(pair.principal, pair.agent);
          const url = key ? normalizeAgentAvatarPath(response.agentPictures[key]) : null;
          if (key && url) pictures.set(key, url);
        }
      }
      if (isMap(response) && isMap(response.profiles)) {
        mergeLiveProfiles(
          response.profiles as Record<
            string,
            { name?: string | null; picture?: string | null } | null
          >,
        );
      }
      setResult({ ...scope, pictures: new Map(pictures) });
    };
    // Pictures are optional. Initials also work offline or after access
    // changes. The lookup owns its retries and its focus/online resume
    // (profile-lookup.ts), and `stop` releases all of it.
    const lookup = runProfileLookup({
      targets: { principals, agents, actors },
      request: (body, signal) =>
        request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        }),
      onAnswer: merge,
      // As before: a refusal drops the pictures; initials still show.
      onFailed: () => setResult(null),
    });
    return () => {
      lookup.stop();
    };
  }, [pageId, reader, targets]);
  return pageId && reader && result?.pageId === pageId && result.reader === reader
    ? result.pictures
    : null;
}
