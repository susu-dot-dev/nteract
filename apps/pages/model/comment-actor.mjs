// @ts-check
/**
 * Who wrote a comment message, read from its `author`
 * (model/comments-doc.mjs).
 *
 * An author names the authenticated person (`principal`). It is an agent's
 * message when it also carries `actor`, `{ id }`: the agent the identity
 * provider verified, acting for that person (model/author.mjs). The host
 * sets it; nothing a client sends does. `driver` is the host's own label for
 * how the request arrived, never a signal of who wrote.
 *
 * An actor routes and displays. It never authorizes: every reader of a
 * thread already holds the account's access to it.
 */
import { actorOf } from "./author.mjs";

/**
 * @typedef {{
 *   principal?: unknown;
 *   driver?: unknown;
 *   actor?: unknown;
 * } | null | undefined} CommentAuthorLike
 */

/** The author's verified agent id, or null for the person alone.
 * @param {CommentAuthorLike} author
 * @returns {string | null}
 */
export const actorIdOf = (author) => actorOf(author?.actor)?.id ?? null;

/** Whether an agent, not the account's person, wrote under `author`.
 * @param {CommentAuthorLike} author
 * @returns {boolean}
 */
export function isAgentAuthor(author) {
  return actorIdOf(author) !== null;
}

/**
 * A key that is equal for two authors exactly when they are the same actor:
 * the same account, and either both its person or both the same agent id.
 * @param {CommentAuthorLike} author
 * @returns {string}
 */
export function actorKey(author) {
  const principal = typeof author?.principal === "string" ? author.principal : "";
  const actor = actorIdOf(author);
  return JSON.stringify(actor === null ? [principal] : [principal, actor]);
}
