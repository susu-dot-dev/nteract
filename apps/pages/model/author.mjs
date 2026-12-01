// @ts-check
/**
 * @typedef {import("../types/pages.d.ts").PagesActor} PagesActor
 * @typedef {{
 *   principal: string;
 *   displayName: string;
 *   driver: string;
 *   actor?: PagesActor;
 * }} StoredAuthor
 * @typedef {{
 *   principal?: string;
 *   displayName?: string;
 *   driver?: string;
 *   actor?: unknown;
 * } | null | undefined} AuthorIdentity
 */

/**
 * The writer a stored record names: `{ principal, displayName, driver,
 * actor? }`. `principal` is the person. `actor` is `{ id }`, the agent the
 * identity provider says is acting for that person. The pair is the writer:
 * a record with an `actor` is "agent `id` on behalf of `principal`", and one
 * without is the person alone. The host sets `actor` from the verified
 * credential; nothing a client sends can set or change it, and the client's
 * own account of itself (a name, a model, a harness) is not stored. `driver`
 * is the host's label for how the request arrived (worker/auth.mjs), and
 * `displayName` is the person's. A comment message's `author`, a source's
 * `producer.by` and a host edit's writer record (worker/host-writers.mjs) are
 * this value, so they never describe a writer differently.
 * @param {AuthorIdentity} identity
 * @returns {StoredAuthor}
 */
export function authorOf(identity) {
  const actor = requireActor(identity);
  return {
    principal: identity?.principal ?? "",
    displayName: identity?.displayName ?? "Collaborator",
    driver: identity?.driver ?? "Browser",
    ...(actor && { actor }),
  };
}

/** The longest actor id a stored writer keeps, in UTF-16 code units. It is
 * the bound the identity provider's id has where it enters
 * (worker/authsu-resource.mjs). */
export const ACTOR_ID_LIMIT = 256;

/** `{ id }` for a usable actor, or undefined: the shape a stored writer holds.
 * Anything else, including an actor with other members, is not usable.
 * @param {unknown} actor
 * @returns {PagesActor | undefined}
 */
export function actorOf(actor) {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return undefined;
  const record = /** @type {Record<string, unknown>} */ (actor);
  const id = record.id;
  return Object.keys(record).length === 1 &&
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= ACTOR_ID_LIMIT
    ? { id }
    : undefined;
}

/** The identity's actor, undefined for a person alone, and a 401 for an
 * actor that is present but not `{ id }`. The (person, agent) pair is a hard
 * boundary: a credential that claims an agent and does not name a usable one
 * never degrades to the person, so the write is refused as an authentication
 * failure and nothing is stored.
 * @param {AuthorIdentity} identity
 * @returns {PagesActor | undefined}
 */
export function requireActor(identity) {
  if (!identity || identity.actor === undefined) return undefined;
  const actor = actorOf(identity.actor);
  if (!actor)
    throw Object.assign(new Error("The credential does not name a usable agent"), {
      status: 401,
      code: "actor_invalid",
    });
  return actor;
}

/**
 * The longest attribution labels a stored writer keeps, in UTF-16 code units.
 * They are the bounds those values already have where they enter: a driver
 * label (worker/auth.mjs) and a display name as the Kilo exchange keeps it
 * (worker/kilo-exchange.mjs). The account principal is the authenticated
 * identity and is stored whole.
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
 * driver label is the host's own, within its bound.
 * @template T
 * @param {T} by
 * @returns {T}
 */
export function boundedWriter(by) {
  if (!by || typeof by !== "object" || Array.isArray(by)) return by;
  const record = /** @type {Record<string, unknown>} */ (by);
  if (typeof record.displayName !== "string") return by;
  let displayName = record.displayName.slice(0, WRITER_LIMITS.displayName);
  if (/[\ud800-\udbff]$/.test(displayName)) displayName = displayName.slice(0, -1);
  return /** @type {T} */ ({ ...record, displayName });
}
