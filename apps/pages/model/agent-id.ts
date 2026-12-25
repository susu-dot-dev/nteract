import {
  IDENTITY_PROVIDER,
  isIdentityProviderId,
  type IdentityProviderId,
} from "../identity-provider-id.ts";

/** Maximum stored actor ID length in UTF-16 code units. */
export const ACTOR_ID_LIMIT = 256;

declare const AGENT_ID_BRAND: unique symbol;

/** A canonical, provider-qualified agent ID produced by `formatAgentId` or narrowed by `isAgentId`. */
export type AgentId = `agent:${IdentityProviderId}:${string}` & {
  readonly [AGENT_ID_BRAND]: true;
};

const AGENT_ID_PREFIX = "agent:";

/** Qualify an upstream agent ID without changing the account principal. */
export function formatAgentId(provider: IdentityProviderId, providerAgentId: string): AgentId {
  if (providerAgentId.length === 0) {
    throw new TypeError("Provider agent ID must be non-empty");
  }
  const id = `${AGENT_ID_PREFIX}${provider}:${encodeURIComponent(providerAgentId)}`;
  if (id.length > ACTOR_ID_LIMIT) throw new RangeError("Agent ID exceeds the actor ID limit");
  return id as AgentId;
}

/** Parse only the canonical, provider-qualified representation. */
export function parseAgentId(
  value: unknown,
): { provider: IdentityProviderId; providerAgentId: string } | null {
  if (
    typeof value !== "string" ||
    value.length > ACTOR_ID_LIMIT ||
    !value.startsWith(AGENT_ID_PREFIX)
  ) {
    return null;
  }
  const separator = value.indexOf(":", AGENT_ID_PREFIX.length);
  if (separator < 0) return null;
  const provider = value.slice(AGENT_ID_PREFIX.length, separator);
  if (!isIdentityProviderId(provider)) return null;
  const encoded = value.slice(separator + 1);
  if (encoded.length === 0) return null;
  try {
    const providerAgentId = decodeURIComponent(encoded);
    return encodeURIComponent(providerAgentId) === encoded ? { provider, providerAgentId } : null;
  } catch {
    return null;
  }
}

export function isAgentId(value: unknown): value is AgentId {
  return parseAgentId(value) !== null;
}

/** Stable map key for an authorized `(principal, actorId)` pair. */
export const actorPairKey = (principal: string, actorId: string): string =>
  JSON.stringify([principal, actorId]);

/** Normalize historical actor IDs for display, never for authentication. */
export function normalizeReadAgentId(value: unknown): AgentId | null {
  if (typeof value !== "string" || !value || value.length > ACTOR_ID_LIMIT) return null;
  if (value.startsWith(AGENT_ID_PREFIX)) return isAgentId(value) ? value : null;
  try {
    return formatAgentId(IDENTITY_PROVIDER.AUTHSU, value);
  } catch {
    return null;
  }
}
