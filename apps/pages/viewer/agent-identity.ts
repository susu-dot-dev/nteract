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

/** Placeholder name for a verified agent: "Agent" plus the first 6 chars of its id. */
export const agentDisplayName = (actorId: string): string => `Agent ${actorId.slice(0, 6)}`;

/** What authsu says about a verified agent: its name and picture URL. */
export type ActorProfile = { name: string; picture: string | null };

// The open Page's view of authsu's answer, by actor id: not a copy of record.
// The host re-reads it through its own 5-minute cache; the replica stores nothing.
const actorProfiles = new Map<string, ActorProfile>();
const listeners = new Set<() => void>();
let version = 0;

export function setActorProfiles(next: Map<string, ActorProfile>): void {
  next.forEach((profile, id) => actorProfiles.set(id, profile));
  version++;
  listeners.forEach((listener) => listener());
}
/** Changes exactly when the table does, for `useSyncExternalStore`. */
export const actorProfilesSnapshot = (): number => version;
export const subscribeActorProfiles = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const actorPictureKey = (actorId: string): string => `actor\0${actorId}`;
/** authsu's name for the agent when known, else the placeholder. */
export const actorName = (actorId: string): string =>
  actorProfiles.get(actorId)?.name ?? agentDisplayName(actorId);
