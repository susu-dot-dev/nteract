/** Edits Pages forwards to authsu: a person's profile, an agent's name,
 * picture and labels, and deleting the person's own sandbox.
 *
 * authsu owns all of these. A write goes to authsu first, with the caller's
 * exchanged token, and only when authsu accepts it does Pages drop the cached
 * entry it changed (authsu-profiles.ts), so the next read asks authsu again.
 * Pages never writes its own copy first, and keeps none.
 *
 * Which scope each needs, and what authsu leaves to the token: `agent:update`
 * and `sandbox:revoke` skip the passkey approval for a first-party token, and
 * the profile routes accept an OAuth token that holds `profile:update`. authsu
 * refuses adding app scopes to an agent for anything but a passkey session, so
 * nothing here sends `appScopes`.
 *
 * Every function resolves to `{ ok: true, ... }` or `{ ok: false, reason }`.
 * `reason` is `unauthorized` (no token, a dead one, or a missing scope),
 * `not_found`, `invalid` (authsu refused the value), or `unavailable`.
 * Nothing carries a token or authsu's error text. */
import { authsuFetch, discardBody, readLimited } from "./authsu-http.ts";
import { authsuReader, type AuthsuReader } from "./authsu-reader.ts";
import {
  parseProfile,
  profiles,
  type AuthsuProfiles,
  type Profile,
  type ProfileKind,
} from "./authsu-profiles.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type WriteFailure = "unauthorized" | "not_found" | "invalid" | "unavailable";
export type WriteResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; reason: WriteFailure };

const ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const MAX_NAME = 128;
const MAX_LABELS = 20;
const MAX_LABEL = 64;

type Sent = { reason: WriteFailure } | { response: Response };

async function send(
  reader: AuthsuReader | null,
  method: "PATCH" | "DELETE",
  path: string,
  body: Record<string, unknown> | null,
  fetcher: typeof fetch,
): Promise<Sent> {
  if (!reader?.token) return { reason: "unauthorized" };
  let response: Response;
  try {
    response = await authsuFetch(fetcher, `${reader.issuer}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${reader.token}`,
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  } catch {
    return { reason: "unavailable" };
  }
  if (response.status === 401 || response.status === 403) {
    await discardBody(response);
    return { reason: "unauthorized" };
  }
  if (response.status === 404) {
    await discardBody(response);
    return { reason: "not_found" };
  }
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    return { reason: "unavailable" };
  }
  if (!response.ok) {
    await discardBody(response);
    return { reason: "invalid" };
  }
  return { response };
}

/** The profile authsu returned for a write, or null when it is not one. */
async function answerProfile(reader: AuthsuReader, response: Response): Promise<Profile | null> {
  try {
    return parseProfile(reader.issuer, JSON.parse(await readLimited(response)));
  } catch {
    return null;
  }
}

const validName = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.trim().length <= MAX_NAME;
/** A picture authsu accepts is a built-in value or a picture id it issued; Pages
 * only forwards a string or null (clear), and authsu decides. */
const validPicture = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value.length > 0 && value.length <= 2048);
const validLabels = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_LABELS &&
  value.every((label) => typeof label === "string" && !!label.trim() && label.length <= MAX_LABEL);

export type AgentEdit = {
  name?: string;
  /** A picture value authsu accepts, or null to clear it. */
  picture?: string | null;
  addLabels?: string[];
  removeLabels?: string[];
};

/**
 * Renames, re-pictures or relabels an agent the caller owns. Only name,
 * picture and labels are ever sent; the agent's scopes are not Pages' to widen.
 */
export async function updateAgent(
  env: PagesEnv,
  identity: PagesIdentity,
  id: string,
  edit: AgentEdit,
  { fetcher = fetch, table = profiles }: { fetcher?: typeof fetch; table?: AuthsuProfiles } = {},
): Promise<WriteResult<{ profile: Profile | null }>> {
  const body: Record<string, unknown> = {};
  if (edit.name !== undefined) {
    if (!validName(edit.name)) return { ok: false, reason: "invalid" };
    body.name = edit.name.trim();
  }
  if (edit.picture !== undefined) {
    if (!validPicture(edit.picture)) return { ok: false, reason: "invalid" };
    body.picture = edit.picture;
  }
  for (const key of ["addLabels", "removeLabels"] as const) {
    const labels = edit[key];
    if (labels === undefined) continue;
    if (!validLabels(labels)) return { ok: false, reason: "invalid" };
    body[key] = labels;
  }
  if (!ID.test(id) || !Object.keys(body).length) return { ok: false, reason: "invalid" };
  const reader = await authsuReader(env, identity);
  const sent = await send(reader, "PATCH", `/api/agent/${encodeURIComponent(id)}`, body, fetcher);
  if ("reason" in sent) return { ok: false, reason: sent.reason };
  // authsu accepted it: whatever was cached is stale now.
  forget(table, reader as AuthsuReader, "agent", id);
  return { ok: true, profile: await answerProfile(reader as AuthsuReader, sent.response) };
}

/**
 * Changes the caller's own name or picture at authsu. The caller's entry is
 * dropped under the organization directory's key for them.
 */
export async function updateProfile(
  env: PagesEnv,
  identity: PagesIdentity,
  edit: { name?: string; picture?: string | null },
  { fetcher = fetch, table = profiles }: { fetcher?: typeof fetch; table?: AuthsuProfiles } = {},
): Promise<WriteResult<{ profile: Profile | null }>> {
  const body: Record<string, unknown> = {};
  if (edit.name !== undefined) {
    if (!validName(edit.name)) return { ok: false, reason: "invalid" };
    body.name = edit.name.trim();
  }
  if (edit.picture !== undefined) {
    if (!validPicture(edit.picture)) return { ok: false, reason: "invalid" };
    body.picture = edit.picture;
  }
  if (!Object.keys(body).length) return { ok: false, reason: "invalid" };
  const reader = await authsuReader(env, identity);
  const sent = await send(reader, "PATCH", "/api/profile", body, fetcher);
  if ("reason" in sent) return { ok: false, reason: sent.reason };
  // Colleagues read this person by account id, which is in their principal.
  const account = accountIdOf(identity.principal);
  if (account) forget(table, reader as AuthsuReader, "user", account);
  return { ok: true, profile: await answerProfile(reader as AuthsuReader, sent.response) };
}

/**
 * Deletes a sandbox the caller created. authsu refuses a standard
 * organization, and one the caller does not own.
 */
export async function deleteSandbox(
  env: PagesEnv,
  identity: PagesIdentity,
  id: string,
  { fetcher = fetch, table = profiles }: { fetcher?: typeof fetch; table?: AuthsuProfiles } = {},
): Promise<WriteResult> {
  if (!ID.test(id)) return { ok: false, reason: "invalid" };
  const reader = await authsuReader(env, identity);
  const sent = await send(reader, "DELETE", `/api/org/${encodeURIComponent(id)}`, null, fetcher);
  if ("reason" in sent) return { ok: false, reason: sent.reason };
  await discardBody(sent.response);
  forget(table, reader as AuthsuReader, "org", id);
  return { ok: true };
}

function forget(table: AuthsuProfiles, reader: AuthsuReader, kind: ProfileKind, id: string) {
  table.drop(reader.issuer, kind, id, reader.principal);
}

/** The account id inside `user:<namespace>:<encoded id>`, or null. */
function accountIdOf(principal: string): string | null {
  const last = principal.split(":").at(-1);
  if (!last) return null;
  try {
    return decodeURIComponent(last) || null;
  } catch {
    return null;
  }
}
