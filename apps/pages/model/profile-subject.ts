/**
 * Versioned per-subject profile model and wire protocol for Pages.
 *
 * Every user, verified agent, and organization profile is stored normatively as
 * a single versioned SQLite row in the `Profiles` Durable Object and synced to
 * browsers as lightweight JSON records over an in-band WebSocket protocol.
 *
 * Subject keys are opaque 32-hex-char hashes derived from `(namespace, id)` so
 * raw principals (such as Tailscale's email-shaped principals) never appear in
 * capability grant tokens, WebSocket frames, or IndexedDB keys.
 */
import type { AgentId } from "./agent-id.ts";

export type ProfileKind = "user" | "agent" | "org";

export type ProfileValues = {
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
};

export type UserProfile = ProfileValues;

export type VerifiedAgentProfile = ProfileValues & {
  ownerPrincipal: string | null;
};

export type OrganizationProfile = ProfileValues;

export type ProfileSnapshot = ProfileValues & {
  ownerPrincipal?: string | null;
};

export type ProfileRecord = {
  key: string;
  kind: ProfileKind;
  version: number;
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
  ownerPrincipal?: string | null;
};

export type ProfileSubscribeMessage = {
  type: "subscribe";
  auto?: boolean;
  grants?: string[];
  epoch?: string;
  known?: Record<string, number>;
};

export type ProfileUnsubscribeMessage = {
  type: "unsubscribe";
  keys: string[];
};

export type ProfileClientMessage = ProfileSubscribeMessage | ProfileUnsubscribeMessage;

export type ProfileSnapshotMessage = {
  type: "snapshot";
  epoch?: string;
  profiles: ProfileRecord[];
  missing?: string[];
  rejectedGrants?: string[];
};

export type ProfileUpdateMessage = {
  type: "update";
  profiles: ProfileRecord[];
};

export type ProfileErrorMessage = {
  type: "error";
  code: string;
  message: string;
};

export type ProfileServerMessage =
  | ProfileSnapshotMessage
  | ProfileUpdateMessage
  | ProfileErrorMessage;

export const PROFILE_USER_NAMESPACE = "pages-profile-user";
export const PROFILE_AGENT_NAMESPACE = "pages-profile-agent";
export const PROFILE_ORG_NAMESPACE = "pages-profile-org";
export const PROFILE_KEY_PATTERN = /^[0-9a-f]{32}$/;

export const MAX_GRANTS_PER_SUBSCRIBE = 64;
export const MAX_KNOWN_PER_SUBSCRIBE = 2_048;
export const MAX_KEYS_PER_UNSUBSCRIBE = 2_048;
export const MAX_CLIENT_FRAME_BYTES = 512 * 1024;
const MAX_PICTURE_URL_LENGTH = 2_048;
const BUILTIN_PICTURE_TOKEN = /^(?:sprite|monogram):[a-zA-Z0-9:_-]{1,256}$/u;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const textEncoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return value;
}

async function deriveSubjectKey(namespace: string, subject: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", textEncoder.encode(`${namespace}\0${subject}`)),
  );
  return hex(digest.subarray(0, 16));
}

/** Deterministic 32-hex-char wire/storage key for a user principal. */
export async function userProfileKey(principal: string): Promise<string> {
  return deriveSubjectKey(PROFILE_USER_NAMESPACE, requireNonEmpty(principal, "principal"));
}

/** Deterministic 32-hex-char wire/storage key for a canonical verified agent ID. */
export async function agentProfileKey(agentId: AgentId): Promise<string> {
  return deriveSubjectKey(PROFILE_AGENT_NAMESPACE, requireNonEmpty(agentId, "agentId"));
}

/** Deterministic 32-hex-char wire/storage key for an organization. */
export async function orgProfileKey(provider: string, organizationId: string): Promise<string> {
  requireNonEmpty(provider, "provider");
  requireNonEmpty(organizationId, "organizationId");
  return deriveSubjectKey(PROFILE_ORG_NAMESPACE, `${provider}\0${organizationId}`);
}

/** Validate a stored profile picture descriptor (https:, loopback http:, or sprite:/monogram:). */
export function isValidPictureUrl(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PICTURE_URL_LENGTH || hasControlChar(value)) {
    return false;
  }
  if (BUILTIN_PICTURE_TOKEN.test(value)) return true;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  return (
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))
  );
}

/**
 * Resolve the effective next snapshot when applying `incoming` over `previous`.
 *
 * A tombstone (`removed: true`) with `null` display or owner fields preserves
 * the previously recorded display values so attribution for revoked users,
 * expired sandbox agents, and deleted orgs stays legible.
 */
export function resolveProfileUpdate(
  previous: ProfileSnapshot | null,
  incoming: ProfileSnapshot,
  isAgent = false,
): ProfileSnapshot {
  const displayName =
    incoming.removed && incoming.displayName === null
      ? (previous?.displayName ?? null)
      : incoming.displayName;
  const pictureUrl =
    incoming.removed && incoming.pictureUrl === null
      ? (previous?.pictureUrl ?? null)
      : incoming.pictureUrl;
  if (!isAgent) {
    return { displayName, pictureUrl, removed: incoming.removed };
  }
  const incomingOwner = incoming.ownerPrincipal ?? null;
  const ownerPrincipal =
    incoming.removed && incomingOwner === null ? (previous?.ownerPrincipal ?? null) : incomingOwner;
  return { displayName, pictureUrl, removed: incoming.removed, ownerPrincipal };
}

/** Whether applying `incoming` over `previous` changes any rendered field. */
export function profileDisplayChanged(
  previous: ProfileSnapshot | null,
  incoming: ProfileSnapshot,
  isAgent = false,
): boolean {
  if (!previous) return true;
  const resolved = resolveProfileUpdate(previous, incoming, isAgent);
  if (
    previous.displayName !== resolved.displayName ||
    previous.pictureUrl !== resolved.pictureUrl ||
    previous.removed !== resolved.removed
  ) {
    return true;
  }
  if (isAgent && (previous.ownerPrincipal ?? null) !== (resolved.ownerPrincipal ?? null)) {
    return true;
  }
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProfileKind(value: unknown): value is ProfileKind {
  return value === "user" || value === "agent" || value === "org";
}

function isPositiveVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate a decoded wire/cache `ProfileRecord`. */
export function isProfileRecord(value: unknown): value is ProfileRecord {
  if (!isObject(value)) return false;
  if (typeof value.key !== "string" || !PROFILE_KEY_PATTERN.test(value.key)) return false;
  if (!isProfileKind(value.kind)) return false;
  if (!isPositiveVersion(value.version)) return false;
  if (!(value.displayName === null || typeof value.displayName === "string")) return false;
  if (
    !(
      value.pictureUrl === null ||
      (typeof value.pictureUrl === "string" && isValidPictureUrl(value.pictureUrl))
    )
  ) {
    return false;
  }
  if (typeof value.removed !== "boolean") return false;
  if (value.kind === "agent") {
    if (
      value.ownerPrincipal !== undefined &&
      value.ownerPrincipal !== null &&
      typeof value.ownerPrincipal !== "string"
    ) {
      return false;
    }
  } else if (value.ownerPrincipal !== undefined) {
    return false;
  }
  return true;
}

/** Parse and validate a client-to-DO WebSocket JSON frame. Returns `null` when malformed. */
export function parseProfileClientMessage(raw: string): ProfileClientMessage | null {
  if (raw.length === 0 || raw.length > MAX_CLIENT_FRAME_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.type !== "string") return null;

  if (parsed.type === "subscribe") {
    if (parsed.auto !== undefined && typeof parsed.auto !== "boolean") return null;
    let grants: string[] | undefined;
    if (parsed.grants !== undefined) {
      if (
        !Array.isArray(parsed.grants) ||
        parsed.grants.length > MAX_GRANTS_PER_SUBSCRIBE ||
        !parsed.grants.every((g) => typeof g === "string" && g.length > 0 && g.length <= 16_384)
      ) {
        return null;
      }
      grants = parsed.grants;
    }
    let epoch: string | undefined;
    if (parsed.epoch !== undefined) {
      if (
        typeof parsed.epoch !== "string" ||
        parsed.epoch.length === 0 ||
        parsed.epoch.length > 64
      ) {
        return null;
      }
      epoch = parsed.epoch;
    }
    let known: Record<string, number> | undefined;
    if (parsed.known !== undefined) {
      if (!isObject(parsed.known)) return null;
      const entries = Object.entries(parsed.known);
      if (entries.length > MAX_KNOWN_PER_SUBSCRIBE) return null;
      known = Object.create(null) as Record<string, number>;
      for (const [key, version] of entries) {
        if (!PROFILE_KEY_PATTERN.test(key) || !isNonNegativeVersion(version)) return null;
        known[key] = version;
      }
    }
    return {
      type: "subscribe",
      ...(parsed.auto !== undefined && { auto: parsed.auto }),
      ...(grants !== undefined && { grants }),
      ...(epoch !== undefined && { epoch }),
      ...(known !== undefined && { known }),
    };
  }

  if (parsed.type === "unsubscribe") {
    if (
      !Array.isArray(parsed.keys) ||
      parsed.keys.length > MAX_KEYS_PER_UNSUBSCRIBE ||
      !parsed.keys.every((k) => typeof k === "string" && PROFILE_KEY_PATTERN.test(k))
    ) {
      return null;
    }
    return { type: "unsubscribe", keys: parsed.keys };
  }

  return null;
}

/** Parse and validate a DO-to-client WebSocket JSON frame. Returns `null` when malformed. */
export function parseProfileServerMessage(raw: string): ProfileServerMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.type !== "string") return null;

  if (parsed.type === "snapshot") {
    let epoch: string | undefined;
    if (parsed.epoch !== undefined) {
      if (
        typeof parsed.epoch !== "string" ||
        parsed.epoch.length === 0 ||
        parsed.epoch.length > 64
      ) {
        return null;
      }
      epoch = parsed.epoch;
    }
    if (!Array.isArray(parsed.profiles) || !parsed.profiles.every(isProfileRecord)) return null;
    if (
      parsed.missing !== undefined &&
      (!Array.isArray(parsed.missing) ||
        !parsed.missing.every((k) => typeof k === "string" && PROFILE_KEY_PATTERN.test(k)))
    ) {
      return null;
    }
    if (
      parsed.rejectedGrants !== undefined &&
      (!Array.isArray(parsed.rejectedGrants) ||
        !parsed.rejectedGrants.every((g) => typeof g === "string"))
    ) {
      return null;
    }
    return {
      type: "snapshot",
      ...(epoch !== undefined && { epoch }),
      profiles: parsed.profiles,
      ...(parsed.missing !== undefined && { missing: parsed.missing }),
      ...(parsed.rejectedGrants !== undefined && { rejectedGrants: parsed.rejectedGrants }),
    };
  }

  if (parsed.type === "update") {
    if (!Array.isArray(parsed.profiles) || !parsed.profiles.every(isProfileRecord)) return null;
    return { type: "update", profiles: parsed.profiles };
  }

  if (parsed.type === "error") {
    if (typeof parsed.code !== "string" || typeof parsed.message !== "string") return null;
    return { type: "error", code: parsed.code, message: parsed.message };
  }

  return null;
}
