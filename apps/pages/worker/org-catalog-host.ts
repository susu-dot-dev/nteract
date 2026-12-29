/**
 * `OrgCatalog` Durable Object: per-organization normative catalog for
 * organization-hosted Projects, Page trees, Trash metadata, durable operation
 * intents, and trigger-maintained quota counters.
 *
 * Keyed by canonical `normalizeOrgId(orgId)` via `env.ORG_CATALOGS.getByName(orgId)`.
 * PR 1 establishes the DO foundation, schema, triggers, quota-sync helper, and
 * internal seams consumed by `Page` DOs (`/internal/creation-check`,
 * `/internal/location`, `/internal/projection`, `/internal/content-activity`,
 * `/internal/quota-sync`). External CRUD and listing routes arrive in PR 2/3.
 */
import type { PagesD1Database } from "../types/pages.d.ts";
import { HttpError, errorResponse, json, logFailure, readJson } from "./auth.ts";
import { validTime } from "./content-activity.ts";
import {
  type OrgCatalogStorage,
  type OrgQuotaState,
  applyContentActivity,
  applyTitleProjection,
  ensureOrgCatalogSchema,
  lookupCreationCheck,
  lookupLocation,
  orgProjectVisibility,
  parseOrgProjectAcl,
  readQuotaState,
} from "./org-catalog-sql.ts";
import { upsertOrgQuotaAccount } from "./org-quota.ts";
import { normalizeOrgId } from "./quota-rule-match.ts";
import { validPageId } from "./registration.ts";

export type OrgCatalogHostEnv = {
  DB?: PagesD1Database;
  PAGES_ORG_PROJECTS?: string;
  [key: string]: unknown;
};

export type OrgCatalogState = {
  id?: { name?: string };
  storage: OrgCatalogStorage & { sync?(): Promise<void> };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil?(promise: Promise<unknown>): void;
};

/**
 * Namespace-safe D1 `org_quota_accounts.principal` key for an organization's
 * `OrgCatalog` quota row. Uses `encodeURIComponent` so arbitrary normalized
 * org IDs cannot collide with user principals (`authsu:`, `google:`, etc.) or
 * delimiter characters.
 */
export function orgQuotaAccountKey(orgId: string): string {
  const normalized = normalizeOrgId(orgId);
  if (!normalized) throw new TypeError("Invalid organization id");
  return `org:${encodeURIComponent(normalized)}`;
}

/**
 * Sync an `OrgCatalog` DO's trigger-maintained `quota_state` to D1
 * `org_quota_accounts`, guarded on:
 *   1. Both `doOrgId` and `orgId` normalize via `normalizeOrgId` and match.
 *   2. `counts.count_seq` is a safe integer >= 1 (D1 CHECK constraint).
 *   3. `env.DB` is bound.
 */
export async function syncOrgCatalogQuotaToD1(
  env: { DB?: PagesD1Database },
  input: {
    doOrgId: unknown;
    orgId: unknown;
    counts: OrgQuotaState;
    now?: number;
  },
): Promise<boolean> {
  const normalizedDo = normalizeOrgId(input.doOrgId);
  const normalizedTarget = normalizeOrgId(input.orgId);
  if (!normalizedDo || !normalizedTarget || normalizedDo !== normalizedTarget) return false;
  if (!Number.isSafeInteger(input.counts.count_seq) || input.counts.count_seq < 1) return false;
  if (!env.DB) return false;
  await upsertOrgQuotaAccount(env.DB, {
    orgId: normalizedTarget,
    principal: orgQuotaAccountKey(normalizedTarget),
    activeCount: input.counts.active_count,
    trashCount: input.counts.trash_count,
    countSeq: input.counts.count_seq,
    ...(input.now !== undefined ? { updatedAt: input.now } : {}),
  });
  return true;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export class OrgCatalog {
  ctx: OrgCatalogState;
  env: OrgCatalogHostEnv;
  now: () => number;
  ready: Promise<void>;

  constructor(ctx: OrgCatalogState, env: OrgCatalogHostEnv, options: { now?: () => number } = {}) {
    this.ctx = ctx;
    this.env = env;
    this.now = options.now ?? (() => Date.now());
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      ensureOrgCatalogSchema(this.ctx.storage, () => new Date(this.now()).toISOString());
    });
  }

  /** Canonical org ID pinned to this Durable Object's name. */
  orgId(): string {
    const normalized = normalizeOrgId(this.ctx.id?.name);
    if (!normalized) throw new HttpError(400, "Invalid organization id", "invalid_org_id");
    return normalized;
  }

  /** Schedule a best-effort D1 `org_quota_accounts` sync after a quota mutation. */
  scheduleQuotaSync(orgId: string): void {
    const counts = readQuotaState(this.ctx.storage);
    if (counts.count_seq < 1 || !this.env.DB) return;
    const work = syncOrgCatalogQuotaToD1(this.env, {
      doOrgId: orgId,
      orgId,
      counts,
      now: this.now(),
    }).catch((error) => {
      logFailure(error, "org-catalog-quota-sync");
    });
    if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(work);
    else void work;
  }

  async fetch(request: Request): Promise<Response> {
    try {
      await this.ready;
      const url = new URL(request.url);
      const path = url.pathname;
      if (!path.startsWith("/internal/")) throw new HttpError(404, "Not found");
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");

      const doOrgId = this.orgId();
      const body = asObject(await readJson(request));
      if (body.org_id !== undefined && body.org_id !== null) {
        const requestedOrgId = normalizeOrgId(body.org_id);
        if (!requestedOrgId) throw new HttpError(400, "Invalid org_id", "invalid_org_id");
        if (requestedOrgId !== doOrgId)
          throw new HttpError(403, "Organization mismatch", "org_mismatch");
      }

      if (path === "/internal/creation-check") return this.handleCreationCheck(doOrgId, body);
      if (path === "/internal/location") return this.handleLocation(doOrgId, body);
      if (path === "/internal/projection") return this.handleProjection(body);
      if (path === "/internal/content-activity") return this.handleContentActivity(body);
      if (path === "/internal/quota-sync") return await this.handleQuotaSync(doOrgId);

      throw new HttpError(404, "Not found");
    } catch (error) {
      return errorResponse(error, "org-catalog");
    }
  }

  private handleCreationCheck(doOrgId: string, body: Record<string, unknown>): Response {
    if (!validPageId(body.page_id)) throw new HttpError(400, "Invalid page_id");
    const found = lookupCreationCheck(this.ctx.storage, body.page_id);
    if (!found) throw new HttpError(404, "Creation reservation not found", "creation_not_found");
    return json({
      org_id: doOrgId,
      page_id: found.page_id,
      project_id: found.project_id,
      owner: found.owner,
      agent_id: found.agent_id,
      kind: found.kind,
    });
  }

  private handleLocation(doOrgId: string, body: Record<string, unknown>): Response {
    if (!validPageId(body.page_id)) throw new HttpError(400, "Invalid page_id");
    const includeTrashed = body.include_trashed === true;
    const spaceDeletionId =
      typeof body.space_deletion_id === "string" && body.space_deletion_id.length > 0
        ? body.space_deletion_id
        : undefined;
    const located = lookupLocation(this.ctx.storage, body.page_id, {
      includeTrashed,
      spaceDeletionId,
    });
    if (!located.found) {
      return json({
        org_id: doOrgId,
        project_id: null,
        state: null,
        kind: null,
        project: null,
      });
    }
    const acl = parseOrgProjectAcl(
      located.project.acl_json,
      doOrgId,
      located.project.org_namespace,
    );
    return json({
      org_id: doOrgId,
      project_id: located.project_id,
      state: located.state,
      kind: located.kind,
      project: {
        space_id: located.project.project_id,
        org_id: doOrgId,
        org_namespace: located.project.org_namespace,
        owner: located.project.owner,
        visibility: orgProjectVisibility(acl),
        acl,
      },
    });
  }

  private handleProjection(body: Record<string, unknown>): Response {
    if (!validPageId(body.page_id)) throw new HttpError(400, "Invalid page_id");
    if (body.remove === true) return json({ ok: true });
    if (body.title === undefined) return this.handleContentActivity(body);
    if (typeof body.observed_at !== "string" || !validTime(body.observed_at))
      throw new HttpError(400, "observed_at must be an ISO time");
    if (
      body.content_updated_at !== undefined &&
      body.content_updated_at !== null &&
      (typeof body.content_updated_at !== "string" || !validTime(body.content_updated_at))
    )
      throw new HttpError(400, "content_updated_at must be an ISO time");

    const result = applyTitleProjection(this.ctx.storage, {
      pageId: body.page_id,
      title: body.title,
      observedAt: body.observed_at,
      keepTime: body.keep_time === true,
      contentUpdatedAt:
        typeof body.content_updated_at === "string" ? body.content_updated_at : null,
      now: this.now(),
    });
    if (result.status === "pending") {
      return json(
        {
          error: "Page creation is still pending; retry projection",
          code: "page_pending",
          retryable: true,
        },
        503,
      );
    }
    if (result.status === "missing") {
      return json(
        {
          error: "Page not found in OrgCatalog",
          code: "page_not_found",
          status: "missing",
        },
        404,
      );
    }
    return json({ ok: true, status: result.status, updated: result.updated });
  }

  private handleContentActivity(body: Record<string, unknown>): Response {
    if (body.title !== undefined || body.remove)
      throw new HttpError(400, "A content report carries only page_id and content_updated_at");
    if (!validPageId(body.page_id)) throw new HttpError(400, "Invalid page_id");
    if (typeof body.content_updated_at !== "string" || !validTime(body.content_updated_at))
      throw new HttpError(400, "content_updated_at must be an ISO time");

    const result = applyContentActivity(this.ctx.storage, {
      pageId: body.page_id,
      contentUpdatedAt: body.content_updated_at,
      now: this.now(),
    });
    if (result.status === "pending") {
      return json(
        {
          error: "Page creation is still pending; retry content activity",
          code: "page_pending",
          retryable: true,
        },
        503,
      );
    }
    if (result.status === "missing") {
      return json(
        {
          error: "Page not found in OrgCatalog",
          code: "page_not_found",
          status: "missing",
        },
        404,
      );
    }
    return json({ ok: true, status: result.status, updated: result.updated });
  }

  private async handleQuotaSync(doOrgId: string): Promise<Response> {
    const counts = readQuotaState(this.ctx.storage);
    const synced = await syncOrgCatalogQuotaToD1(this.env, {
      doOrgId,
      orgId: doOrgId,
      counts,
      now: this.now(),
    });
    return json({ ok: true, org_id: doOrgId, synced, ...counts });
  }
}
