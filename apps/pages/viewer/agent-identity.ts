// How a verified agent actor is parsed and displayed.
//
import { normalizeReadAgentId } from "../model/agent-id.ts";

/** The host-verified agent id of a wire item (`{ actor: { id } }`), or null. */
export function actorIdOf(item: unknown): string | null {
  const actor = item && typeof item === "object" ? (item as { actor?: unknown }).actor : null;
  const id =
    actor && typeof actor === "object" && !Array.isArray(actor)
      ? (actor as { id?: unknown }).id
      : null;
  return normalizeReadAgentId(id);
}

/** Neutral placeholder name for a verified agent when no profile name is loaded. */
export const agentDisplayName = (_actorId: string): string => "Agent";
