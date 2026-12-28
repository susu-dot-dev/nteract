/**
 * Who wrote a comment message, read from its `author`
 * (model/comments-doc.ts).
 *
 * An author names the authenticated account (`principal`) and, for an agent,
 * the verified authsu actor. Client-supplied labels never identify an agent.
 */

import { normalizeReadAgentId } from "./agent-id.ts";

export type CommentAuthorLike =
  | {
      principal?: unknown;
      driver?: unknown;
      actor?: { id?: unknown } | null;
    }
  | null
  | undefined;

const verifiedActorId = (author: CommentAuthorLike): string => {
  const id = author?.actor?.id;
  return normalizeReadAgentId(id) ?? "";
};

/**
 * Whether a recorded actor identifies an agent. An actorless historical
 * author is not evidence that the person, rather than an agent, wrote it.
 */
export function isAgentAuthor(author: CommentAuthorLike): boolean {
  return Boolean(verifiedActorId(author));
}

/**
 * Group authors by account and verified actor. Actorless records share the
 * account key even though they may have been written by different actors.
 */
export function actorKey(author: CommentAuthorLike): string {
  const principal = typeof author?.principal === "string" ? author.principal : "";
  const actorId = verifiedActorId(author);
  if (actorId) return JSON.stringify([principal, "actor", actorId]);
  return JSON.stringify([principal]);
}
