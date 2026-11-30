// How a participant is shown: a person by name, an agent by the verified agent
// id the host got from the identity provider and the person it acts for.
//
// This module is dependency-free on purpose. Comment cards, which load with the
// Home route, and the editor's presence both name an author, and neither may
// pull the other's code in to do it.

const bounded = (value, max) =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/** The host-verified agent id of a wire item (`{ actor: { id } }`), or null.
 * A malformed one is dropped to null and never read as a label. */
export const actorIdOf = (item) =>
  item?.actor && typeof item.actor === "object" && bounded(item.actor.id, 256)
    ? item.actor.id
    : null;

/** The placeholder name for an agent until it is resolved: "Agent", then the
 * first characters of its id, so it is recognizable and never a client label. */
export const agentDisplayName = (actorId) => `Agent ${String(actorId).slice(0, 6)}`;

/** How a participant is shown. A participant is an agent when it carries a
 * verified `actor` (`{ id }` on the wire, or the id string once parsed): the
 * host got it from the identity provider, so it is the one signal here that
 * is not the client's word. The `driver` label never decides it.
 *
 * Until agent names are resolved from the identity provider, an agent shows
 * as "Agent" with a short form of its id, so two agents of one person stay
 * apart. Resolving that id to a name replaces `agentName`; nothing else
 * here changes. */
export function activityIdentity(identity) {
  const name = identity?.displayName?.trim() || "Collaborator";
  const actor = typeof identity?.actor === "string" ? identity.actor || null : actorIdOf(identity);
  const delegated = actor !== null;
  const agentName = delegated ? agentDisplayName(actor) : null;
  return {
    name,
    actor,
    delegated,
    agentName,
    label: delegated ? `${agentName} on behalf of ${name}` : name,
  };
}

/** Who made an edit, for a tooltip: "Agent 019e2a · Kyle" for an agent's edit
 * and the person's name for a person's. */
export function editorLabel(identity) {
  const { name, agentName, delegated } = activityIdentity(identity);
  return delegated ? `${agentName} · ${name}` : name;
}

/** The short name on a peer's caret: the person's name when they're in the
 * browser, otherwise the agent and the person it acts for. */
export function presenceLabel(identity) {
  return editorLabel(identity);
}
