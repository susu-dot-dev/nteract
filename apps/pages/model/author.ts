import { ACTOR_ID_LIMIT, isAgentId, normalizeReadAgentId } from "./agent-id.ts";

export { ACTOR_ID_LIMIT };
export type PagesActor = import("../types/pages.d.ts").PagesActor;
export type StoredAuthor = {
  principal: string;
  displayName: string;
  driver: string;
  actor?: PagesActor;
};
export type AuthorIdentity =
  | {
      principal?: string;
      displayName?: string;
      driver?: string;
      actor?: unknown;
    }
  | null
  | undefined;

/** `{ id }` for a usable actor, or undefined: the shape a stored writer holds.
 * Anything else, including an actor with other members, is not usable. */
export function actorOf(actor: unknown): PagesActor | undefined {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return undefined;
  const record = actor as Record<string, unknown>;
  return Object.keys(record).length === 1 &&
    typeof record.id === "string" &&
    record.id.length > 0 &&
    record.id.length <= ACTOR_ID_LIMIT
    ? { id: record.id }
    : undefined;
}

/** Canonicalize historical authsu actor IDs for display. */
export function normalizedActor(actor: PagesActor): PagesActor | undefined {
  const id = normalizeReadAgentId(actor.id);
  return id ? { id } : undefined;
}

/** The identity's actor, undefined when none is present, and a 401 for an
 * actor that is present but not `{ id }`. The (person, agent) pair is a hard
 * boundary: a credential that claims an agent and does not name a usable one
 * never degrades to the person, so the write is refused as an authentication
 * failure and nothing is stored. */
export function requireActor(identity: AuthorIdentity): PagesActor | undefined {
  if (!identity || identity.actor === undefined) return undefined;
  const actor = actorOf(identity.actor);
  if (!actor || !isAgentId(actor.id))
    throw Object.assign(new Error("The credential does not name a usable agent"), {
      status: 401,
      code: "actor_invalid",
    });
  return actor;
}

/**
 * The writer a stored record names: `{ principal, displayName, driver,
 * actor? }`. `identity` is the authenticated account (`principal`);
 * an actor, when present, comes from its verified credential. A comment
 * message's `author`, a source's `producer.by` and a host edit's writer record
 * (worker/host-writers.ts) are this value, so they never describe a writer
 * differently.
 */
export function authorOf(identity: AuthorIdentity): StoredAuthor {
  const actor = requireActor(identity);
  return {
    principal: identity?.principal ?? "",
    displayName: "",
    driver: identity?.driver ?? "Browser",
    ...(actor && { actor }),
  };
}

/** Copy an author for display without changing the stored attribution. */
export function readAuthor<T extends object>(author: T): T {
  if (!author || typeof author !== "object" || Array.isArray(author)) return author;
  const { actor: raw, agent: _agent, ...rest } = author as T & { actor?: unknown; agent?: unknown };
  const parsed = actorOf(raw);
  const actor = parsed && normalizedActor(parsed);
  return { ...rest, ...(actor && { actor }) } as T;
}

/**
 * The longest attribution labels a stored writer keeps, in UTF-16 code units.
 * The account principal is the authenticated identity and is stored whole.
 */
export const WRITER_LIMITS = Object.freeze({
  displayName: 200,
  driver: 80,
});

/**
 * `by` with its display name cut to WRITER_LIMITS.displayName. A display name
 * comes from the identity provider, not from the request, so a long one is
 * cut as the Kilo exchange cuts one, never refused: refusing would lock the
 * account out of writing. Cutting never leaves half a surrogate pair. The
 * driver is refused at the request's edge when over its bound.
 */
export function boundedWriter<T>(by: T): T {
  if (!by || typeof by !== "object" || Array.isArray(by)) return by;
  const record = by as Record<string, unknown>;
  if (typeof record.displayName !== "string") return by;
  let displayName = record.displayName.slice(0, WRITER_LIMITS.displayName);
  if (/[\ud800-\udbff]$/.test(displayName)) displayName = displayName.slice(0, -1);
  return { ...record, displayName } as T;
}
