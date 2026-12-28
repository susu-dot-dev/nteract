/** Auth events: one structured JSON line per sign-in, sign-out, session
 * expiry, or refused OAuth bearer token. Telemetry is the durable record; the
 * auth tables only hold live state, and expired rows are deleted.
 *
 * Sink: the same Worker console channel as usage.ts. Each line is one JSON
 * object with `event: "pages.auth.v1"` and an `action` from AUTH_ACTIONS.
 *
 * Never recorded: tokens, authorization codes, OAuth state, cookies, session
 * ids, sealed blobs, emails, IP addresses, display names, organization ids or
 * names, or free text. Every field passes an allowlist; a principal that
 * contains `@` is dropped.
 *
 * Emission never fails or delays a request beyond one digest. A record that
 * can't be built is dropped and counted; the next line carries the count as
 * `dropped`. */

const MAX_ORGANIZATIONS = 50;

export type ServerOidcAuthEvent = import("@nteract/session").ServerOidcAuthEvent;
export type ServerSessionRow = import("@nteract/session").ServerSessionRow;
export type AuthEventInput = {
  action: string;
  principal?: unknown;
  credential?: unknown;
  scope?: unknown;
  reason?: unknown;
  phase?: unknown;
  kind?: unknown;
  outcome?: unknown;
  organizations?: unknown;
  now?: Date;
};
export type LogAuthEventInput = AuthEventInput;
export type AuthEventRecord = Record<string, unknown> & {
  service: "nteract-pages-native";
  event: typeof AUTH_EVENT;
  action: string;
  timestamp: string;
  dropped?: number;
};

export const AUTH_EVENT = "pages.auth.v1";
export const AUTH_ACTIONS = Object.freeze([
  "sign_in.succeeded",
  "sign_in.failed",
  "sign_out",
  "session.expired",
  "oauth.token_refused",
]);
const CREDENTIALS = ["oidc", "oauth"];
const SCOPES = new Set([
  "pages:read",
  "pages:write",
  "pages:share",
  "pages:policy",
  "offline_access",
]);
const ENUM = /^[a-z0-9_]{1,64}$/;

/**
 * First 12 hex of SHA-256 over `id`, or undefined. Never throws.
 */
export async function authRef(id: unknown): Promise<string | undefined> {
  if (typeof id !== "string" || !id) return undefined;
  try {
    const bytes = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)),
    );
    return Array.from(bytes.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

const enumOf = (value: unknown) =>
  typeof value === "string" && ENUM.test(value) ? value : undefined;

const oneOf =
  (values: readonly string[]): ((value: unknown) => string | undefined) =>
  (value) =>
    typeof value === "string" && values.includes(value) ? value : undefined;

const principalOf = (value: unknown) =>
  typeof value === "string" &&
  value.length <= 512 &&
  // eslint-disable-next-line no-control-regex
  !/[\x00-\x1f\x7f@\s]/.test(value) &&
  value.includes(":")
    ? value
    : undefined;

const scopeOf = (value: unknown, action: string): string | undefined => {
  if (typeof value !== "string") return undefined;
  // A sign-out from every browser; one from this browser has none.
  if (action === "sign_out") return value === "all" ? value : undefined;
  const parts = value.split(" ").filter(Boolean);
  return parts.length && parts.every((part) => SCOPES.has(part))
    ? [...new Set(parts)].sort().join(" ")
    : undefined;
};

const countOf = (value: unknown) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_ORGANIZATIONS
    ? value
    : undefined;

let dropped = 0;

/**
 * Build one auth record. Unknown keys are dropped; absent values omitted.
 */
export function authEvent({
  action,
  principal,
  credential,
  scope,
  reason,
  phase,
  kind,
  outcome,
  organizations,
  now = new Date(),
}: AuthEventInput): AuthEventRecord {
  if (!(AUTH_ACTIONS as readonly string[]).includes(action))
    throw new TypeError(`Unknown auth action ${action}`);

  const record: AuthEventRecord = {
    service: "nteract-pages-native",
    event: AUTH_EVENT,
    action,
    principal: principalOf(principal),
    credential: oneOf(CREDENTIALS)(credential),
    scope: scopeOf(scope, action),
    reason: enumOf(reason),
    phase: enumOf(phase),
    kind: enumOf(kind),
    outcome: enumOf(outcome),
    organizations: countOf(organizations),
    timestamp: now.toISOString(),
  };
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return record;
}

/**
 * Emit one auth line. Never rejects.
 */
export async function logAuthEvent(
  fields: LogAuthEventInput,
): Promise<AuthEventRecord | undefined> {
  try {
    const record = authEvent(fields);
    if (dropped) record.dropped = dropped;
    console.info(JSON.stringify(record));
    dropped = 0;
    return record;
  } catch {
    dropped++;
    return undefined;
  }
}

/**
 * The `onAuthEvent` callback for apps/notebook-cloud server-oidc.ts. It maps
 * the shared sign-in events onto Pages auth actions. Never throws.
 */
export function recordOidcEvent(event: ServerOidcAuthEvent | null | undefined) {
  try {
    if (event?.type === "sign_in")
      void logAuthEvent({
        action: "sign_in.succeeded",
        principal: event.principal,
        credential: "oidc",
      });
    else if (event?.type === "sign_in_failed")
      void logAuthEvent({
        action: "sign_in.failed",
        credential: "oidc",
        reason: event.reason,
        phase: event.phase,
        kind: event.kind,
        outcome: event.outcome,
      });
    else if (event?.type === "session_expired")
      void logAuthEvent({
        action: "session.expired",
        principal: event.principal,
        credential: "oidc",
        reason: event.reason,
      });
  } catch {
    dropped++;
  }
}

/**
 * The principal in a stored browser session row, or undefined.
 */
export function sessionRowPrincipal(
  row: Pick<ServerSessionRow, "session_json"> | null | undefined,
): string | undefined {
  try {
    const principal = JSON.parse(row?.session_json ?? "null")?.principal;
    return typeof principal === "string" ? principal : undefined;
  } catch {
    return undefined;
  }
}
