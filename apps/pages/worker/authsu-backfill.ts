import { AuthsuConfigError, authsuIssuer, authsuPrincipalNamespace } from "./authsu-config.ts";
import {
  authsuFetch,
  AuthsuProtocolError,
  AuthsuUnavailable,
  discardBody,
  readLimited,
} from "./authsu-http.ts";
import { adminApiKeyFor, type AuthsuSyncSubject } from "./authsu-sync-source.ts";
import { isLoopbackHost } from "./http-safety.ts";
import { listAuthsuProfileSubjects, refreshAuthsuSubject } from "./profiles-client.ts";

export const LOCAL_AUTHSU_BACKFILL_PATH = "/dev/authsu-backfill";
const MAX_LOCAL_BACKFILL_PASSES = 100;

export type AuthsuBackfillResult =
  | { status: "skipped" }
  | { status: "conflict" }
  | { status: "complete"; phase?: Phase; refreshed?: number }
  | { status: "progress"; phase: Phase; refreshed: number };

type PagesEnv = import("../types/pages.d.ts").PagesEnv;
type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
type Kind = AuthsuSyncSubject["kind"];
type InventoryCursor = { kind: Kind; after: string | null };
type Cursor = string | InventoryCursor | null;
type Phase = "user" | "agent" | "org" | "inventory";
type Page = { subjects: AuthsuSyncSubject[]; next: Cursor };
type DurableBackfillState =
  | { name: "listing"; phase: Phase; cursor: Cursor }
  | { name: "refreshing"; phase: Phase; page: Page }
  | { name: "complete" };
type BackfillState =
  | DurableBackfillState
  | { name: "persisting-page"; phase: Phase; page: Page }
  | { name: "persisting-progress"; next: DurableBackfillState };
type BackfillEvent = { type: "listed"; page: Page } | { type: "refreshed" } | { type: "persisted" };

const PAGE_SIZE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const PHASES: readonly Phase[] = ["user", "agent", "org", "inventory"];

/** Page IDs are recorded before refresh so a retry cannot lose a deleted subject. */
export function authsuBackfillStep(state: BackfillState, event: BackfillEvent): BackfillState {
  if (state.name === "listing" && event.type === "listed") {
    return { name: "persisting-page", phase: state.phase, page: event.page };
  }
  if (state.name === "persisting-page" && event.type === "persisted") {
    return { name: "refreshing", phase: state.phase, page: state.page };
  }
  if (state.name === "refreshing" && event.type === "refreshed") {
    if (state.page.next !== null) {
      return {
        name: "persisting-progress",
        next: { name: "listing", phase: state.phase, cursor: state.page.next },
      };
    }
    const next = PHASES[PHASES.indexOf(state.phase) + 1];
    return {
      name: "persisting-progress",
      next: next ? { name: "listing", phase: next, cursor: null } : { name: "complete" },
    };
  }
  if (state.name === "persisting-progress" && event.type === "persisted") {
    return state.next;
  }
  throw new Error("Invalid authsu backfill transition");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function listSourcePage(
  env: PagesEnv,
  phase: Exclude<Phase, "inventory">,
  cursor: string | null,
): Promise<Page> {
  const issuer = authsuIssuer(env);
  if (!issuer) throw new AuthsuProtocolError();
  const path = phase === "user" ? "user" : `admin/${phase}`;
  const url = new URL(`${issuer}/api/${path}`);
  url.searchParams.set("limit", String(PAGE_SIZE));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  const response = await authsuFetch(fetch, url, {
    headers: { Authorization: `Bearer ${adminApiKeyFor(env)}` },
  });
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    throw new AuthsuUnavailable(response.status);
  }
  if (response.status !== 200) {
    await discardBody(response);
    throw new AuthsuProtocolError("authsu profile list request failed");
  }
  let value: unknown;
  try {
    value = JSON.parse(await readLimited(response));
  } catch (error) {
    if (error instanceof AuthsuUnavailable) throw error;
    throw new AuthsuProtocolError();
  }
  const field = phase === "user" ? "users" : phase === "agent" ? "agents" : "orgs";
  if (!record(value) || !Array.isArray(value[field]) || value[field].length > PAGE_SIZE) {
    throw new AuthsuProtocolError();
  }
  const subjects: AuthsuSyncSubject[] = [];
  let previous = cursor;
  for (const item of value[field]) {
    if (
      !record(item) ||
      typeof item.id !== "string" ||
      !UUID.test(item.id) ||
      (previous !== null && item.id >= previous)
    )
      throw new AuthsuProtocolError();
    previous = item.id;
    if (phase === "org" && item.kind !== "standard" && item.kind !== "sandbox") {
      throw new AuthsuProtocolError();
    }
    // Authsu's change feed covers standard organizations, not sandboxes.
    if (phase !== "org" || item.kind === "standard") subjects.push({ kind: phase, id: item.id });
  }
  const next = value.next === undefined ? null : value.next;
  if (
    next !== null &&
    (value[field].length === 0 || typeof next !== "string" || !UUID.test(next) || next !== previous)
  ) {
    throw new AuthsuProtocolError();
  }
  return { subjects, next };
}

/** One bounded pass. Completion and the pending page survive Worker restarts. */
export async function runAuthsuBackfill(env: PagesEnv): Promise<AuthsuBackfillResult> {
  const issuer = authsuIssuer(env);
  if (!issuer) return { status: "skipped" };
  const db = env.DB as PagesD1Database | undefined;
  if (!db?.prepare || !env.PROFILES) throw new Error("Authsu backfill storage is unavailable");
  const namespace = authsuPrincipalNamespace(env);
  // This D1 row is the normative checkpoint, including any not-yet-refreshed IDs.
  await db
    .prepare(`CREATE TABLE IF NOT EXISTS pages_authsu_backfill (
    issuer TEXT NOT NULL, namespace TEXT NOT NULL, state TEXT NOT NULL,
    generation INTEGER NOT NULL, PRIMARY KEY (issuer, namespace)
  )`)
    .run();
  let row = await db
    .prepare(
      "SELECT state, generation FROM pages_authsu_backfill WHERE issuer = ? AND namespace = ?",
    )
    .bind(issuer, namespace)
    .first<{ state: string; generation: number }>();
  if (!row) {
    // Profiles are not issuer-scoped; another issuer requires a profile migration.
    await db
      .prepare(
        `INSERT OR IGNORE INTO pages_authsu_backfill (issuer, namespace, state, generation)
         SELECT ?, ?, ?, 0 WHERE NOT EXISTS (
           SELECT 1 FROM pages_authsu_backfill WHERE issuer != ?
         )`,
      )
      .bind(
        issuer,
        namespace,
        JSON.stringify({ name: "listing", phase: "user", cursor: null }),
        issuer,
      )
      .run();
    row = await db
      .prepare(
        "SELECT state, generation FROM pages_authsu_backfill WHERE issuer = ? AND namespace = ?",
      )
      .bind(issuer, namespace)
      .first<{ state: string; generation: number }>();
  }
  if (!row) {
    console.error(JSON.stringify({ event: "pages.authsu_backfill", outcome: "issuer_mismatch" }));
    throw new Error("Authsu backfill issuer differs from existing profile inventory");
  }
  if (typeof row.state !== "string" || !Number.isSafeInteger(row.generation)) {
    throw new Error("Invalid authsu backfill state");
  }
  let state: DurableBackfillState;
  try {
    state = JSON.parse(row.state) as DurableBackfillState;
  } catch {
    throw new Error("Invalid authsu backfill state");
  }
  if (!record(state) || !["listing", "refreshing", "complete"].includes(state.name)) {
    throw new Error("Invalid authsu backfill state");
  }
  if (state.name === "complete") return { status: "complete" };
  if (!PHASES.includes(state.phase)) throw new Error("Invalid authsu backfill state");

  let generation = row.generation;
  async function save(next: DurableBackfillState): Promise<boolean> {
    const result = await db!
      .prepare(
        `UPDATE pages_authsu_backfill SET state = ?, generation = generation + 1
       WHERE issuer = ? AND namespace = ? AND generation = ?`,
      )
      .bind(JSON.stringify(next), issuer, namespace, generation)
      .run();
    if (result.meta?.changes !== 1) return false;
    generation++;
    return true;
  }

  if (state.name === "listing") {
    let page: Page;
    if (state.phase === "inventory") {
      const result = await listAuthsuProfileSubjects(env, {
        cursor: state.cursor as InventoryCursor | null,
        limit: PAGE_SIZE,
        expectedIdentity: { issuer, namespace },
      });
      page = { subjects: result.subjects, next: result.nextCursor };
    } else {
      if (state.cursor !== null && typeof state.cursor !== "string")
        throw new Error("Invalid authsu backfill cursor");
      page = await listSourcePage(env, state.phase, state.cursor);
    }
    const persisting = authsuBackfillStep(state, { type: "listed", page });
    if (persisting.name !== "persisting-page")
      throw new Error("Invalid authsu backfill transition");
    const next = authsuBackfillStep(persisting, { type: "persisted" });
    if (next.name !== "refreshing") throw new Error("Invalid authsu backfill transition");
    if (!(await save(next))) return { status: "conflict" };
    state = next;
  }
  if (
    state.name !== "refreshing" ||
    !record(state.page) ||
    !Array.isArray(state.page.subjects) ||
    state.page.subjects.length > PAGE_SIZE
  )
    throw new Error("Invalid authsu backfill state");
  for (const subject of state.page.subjects) {
    await refreshAuthsuSubject(env, subject, { issuer, namespace });
  }
  const persisting = authsuBackfillStep(state, { type: "refreshed" });
  if (persisting.name !== "persisting-progress")
    throw new Error("Invalid authsu backfill transition");
  const next = authsuBackfillStep(persisting, { type: "persisted" });
  if (next.name !== "listing" && next.name !== "complete")
    throw new Error("Invalid authsu backfill transition");
  if (await save(next)) {
    const result = {
      status: next.name === "complete" ? ("complete" as const) : ("progress" as const),
      phase: state.phase,
      refreshed: state.page.subjects.length,
    };
    console.log(
      JSON.stringify({
        event: "pages.authsu_backfill",
        phase: result.phase,
        refreshed: result.refreshed,
        outcome: result.status,
      }),
    );
    return result;
  }
  return { status: "conflict" };
}

/**
 * Loopback-only local development trigger for `POST /dev/authsu-backfill`.
 * Never mounts unless `NOTEBOOK_CLOUD_LOCAL_OIDC === "true"` and the request
 * targets a loopback host, matching `/dev/oidc`.
 */
export async function handleLocalAuthsuBackfill(
  request: Request,
  env: PagesEnv,
): Promise<Response | null> {
  const url = URL.parse(request.url);
  if (!url || url.pathname !== LOCAL_AUTHSU_BACKFILL_PATH) return null;
  if (env.NOTEBOOK_CLOUD_LOCAL_OIDC !== "true" || !isLoopbackHost(url.hostname)) return null;
  const headers = { "cache-control": "no-store" };
  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { ...headers, allow: "POST" } },
    );
  }
  const origin = request.headers.get("origin");
  if (origin) {
    const parsed = URL.parse(origin);
    if (!parsed || !isLoopbackHost(parsed.hostname)) {
      return Response.json({ error: "cross_origin_refused" }, { status: 403, headers });
    }
  }
  let passes = 0;
  let refreshed = 0;
  let lastPhase: Phase | undefined;
  let last: AuthsuBackfillResult = { status: "skipped" };
  try {
    for (; passes < MAX_LOCAL_BACKFILL_PASSES; ) {
      last = await runAuthsuBackfill(env);
      passes++;
      if (last.status === "progress" || last.status === "complete") {
        if (last.phase) lastPhase = last.phase;
        if (last.refreshed) refreshed += last.refreshed;
      }
      if (last.status !== "progress") break;
    }
  } catch (error) {
    if (error instanceof AuthsuConfigError) {
      return Response.json(
        { error: "authsu_misconfigured", message: error.message },
        { status: 400, headers },
      );
    }
    if (error instanceof AuthsuUnavailable) {
      return Response.json(
        { error: "upstream_unavailable", status: error.status },
        { status: 503, headers },
      );
    }
    if (error instanceof AuthsuProtocolError) {
      return Response.json(
        { error: "upstream_protocol_error", message: error.message },
        { status: 502, headers },
      );
    }
    throw error;
  }
  if (last.status === "skipped") {
    return Response.json(
      { error: "authsu_not_configured", message: "PAGES_AUTHSU_URL is not configured." },
      { status: 400, headers },
    );
  }
  if (last.status === "conflict") {
    return Response.json(
      { ok: false, status: "conflict", passes, refreshed },
      { status: 409, headers },
    );
  }
  return Response.json(
    {
      ok: true,
      status: last.status,
      passes,
      refreshed,
      ...(lastPhase ? { phase: lastPhase } : {}),
    },
    { status: 200, headers },
  );
}
