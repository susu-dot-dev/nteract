// How a verified agent actor is parsed and displayed.
//
// This module is dependency-free so comment cards (loaded with the Home route)
// and editor presence can share it without pulling each other's code in.

/** The host-verified agent id of a wire item (`{ actor: { id } }`), or null. */
export function actorIdOf(item: unknown): string | null {
  const actor = item && typeof item === "object" ? (item as { actor?: unknown }).actor : null;
  const id =
    actor && typeof actor === "object" && !Array.isArray(actor)
      ? (actor as { id?: unknown }).id
      : null;
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : null;
}

/** Display name for a verified agent. When a live `name` is known (from the
 * identity provider, via the profile-names store), it is returned; otherwise
 * the placeholder "Agent" plus the first 6 chars of the actor id is used.
 * Call sites that have a live name pass it here; `agentDisplayName(id)` is
 * unchanged for call sites without one. */
export const agentDisplayName = (actorId: string, liveName?: string | null): string =>
  liveName && liveName.trim() ? liveName.trim() : `Agent ${actorId.slice(0, 6)}`;
