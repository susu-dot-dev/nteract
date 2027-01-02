/**
 * `OrgCatalog` Durable Object: per-organization normative catalog for
 * organization-hosted Projects, Page trees, Trash metadata, durable operation
 * intents, and trigger-maintained quota counters.
 *
 * Keyed by canonical `normalizeOrgId(orgId)` via `env.ORG_CATALOGS.getByName(orgId)`.
 * Read-only seams and queries bypass the write queue so reads (including
 * `/internal/creation-check` callbacks from `Page` DOs during `create_space`)
 * never stall behind multi-DO mutations.
 */
import type { PagesD1Database } from "../types/pages.d.ts";
import { HttpError, authenticate, errorResponse, json, logFailure, readJson } from "./auth.ts";
import { validTime } from "./content-activity.ts";
import { registerOrgProjectRoute, tombstoneOrgProjectRoute } from "./org-project-routes.ts";
import {
  handleOrgCreatePage,
  handleOrgLifecyclePage,
  handleOrgListPages,
  handleOrgMovePage,
  handlePageBreadcrumbs,
  orgPageHomeError,
  recoverOrgPageLifecycle,
} from "./org-catalog-pages.ts";
import {
  type OrgProjectsHostContext,
  handleOrgCreateSpace,
  handleOrgDeleteSpace,
  handleOrgGetProjectAccess,
  handleOrgGetSpace,
  handleOrgListSpaces,
  handleOrgManageProjectAccess,
  handleOrgUpdateSpace,
  handleProjectContent,
  orgProjectHomeError,
  recoverOrgProjectDeletion,
} from "./org-catalog-projects.ts";
import {
  type OrgCatalogStorage,
  type OrgOperationRow,
  type OrgQuotaState,
  applyContentActivity,
  applyTitleProjection,
  deleteOperation,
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
import { serialQueue } from "./serial-queue.ts";
import type { NamedNamespace } from "./spaces.ts";

export type OrgCatalogHostEnv = {
  DB?: PagesD1Database;
  PAGES?: NamedNamespace;
  PAGES_ORG_PROJECTS?: string;
  [key: string]: unknown;
};

export type OrgCatalogState = {
  id?: { name?: string };
  storage: OrgCatalogStorage & { sync?(): Promise<void> };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil?(promise: Promise<unknown>): void;
  abort?(reason?: string): void;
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

const PROJECT_TARGETED_OPS = new Set([
  "get_space",
  "update_space",
  "delete_project",
  "get_project_access",
  "manage_project_access",
]);

const PAGE_LIFECYCLE_OPS = new Set(["delete_page", "restore_page", "purge_page"]);

const READ_CATALOG_OPS = new Set(["get_space", "list_spaces", "get_project_access", "list_pages"]);

export const ORG_CATALOG_SWEEP_RETRY_MS = 60 * 1000;

export class OrgCatalog {
  ctx: OrgCatalogState;
  env: OrgCatalogHostEnv;
  now: () => number;
  ready: Promise<void>;
  queue: ReturnType<typeof serialQueue>;

  constructor(ctx: OrgCatalogState, env: OrgCatalogHostEnv, options: { now?: () => number } = {}) {
    this.ctx = ctx;
    this.env = env;
    this.now = options.now ?? (() => Date.now());
    this.queue = serialQueue(this.ctx, "org-catalog");
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      ensureOrgCatalogSchema(this.ctx.storage, () => new Date(this.now()).toISOString());
      await this.scheduleSweepIfNeeded();
    });
  }

  private hasUnsettledRows(): boolean {
    if (
      this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM operations WHERE op_type IN ('delete_page', 'restore_page', 'purge_page') AND state IN ('reserved', 'forwarded') LIMIT 1",
        )
        .toArray().length
    )
      return true;
    const pagePending = this.ctx.storage.sql
      .exec("SELECT 1 FROM pages WHERE state = 'pending' LIMIT 1")
      .toArray();
    if (pagePending.length > 0) return true;
    const projUnsettled = this.ctx.storage.sql
      .exec("SELECT 1 FROM projects WHERE state IN ('pending', 'deleting') LIMIT 1")
      .toArray();
    return projUnsettled.length > 0;
  }

  private async scheduleSweepIfNeeded(delayMs = ORG_CATALOG_SWEEP_RETRY_MS): Promise<void> {
    if (!this.hasUnsettledRows()) {
      const storage = this.ctx.storage as OrgCatalogStorage & {
        deleteAlarm?: () => Promise<void>;
        getAlarm?: () => Promise<number | null>;
      };
      if (typeof storage.deleteAlarm === "function") {
        const scheduled = await storage.getAlarm?.();
        if (scheduled != null || storage.getAlarm === undefined) {
          await storage.deleteAlarm();
        }
      }
      return;
    }
    await this.armSweep(delayMs);
  }

  private async armSweep(delayMs = ORG_CATALOG_SWEEP_RETRY_MS): Promise<void> {
    const storage = this.ctx.storage as OrgCatalogStorage & {
      setAlarm?: (at: number) => Promise<void>;
      getAlarm?: () => Promise<number | null>;
    };
    if (typeof storage.setAlarm !== "function") return;
    const due = this.now() + delayMs;
    const scheduled = await storage.getAlarm?.();
    if (scheduled == null || due < scheduled) await storage.setAlarm(due);
  }

  /** Release a missing creation's row and nonce in the same transaction. */
  private releaseMissingCreation(kind: "page" | "project", id: string): boolean {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const table = kind === "page" ? "pages" : "projects";
      const idColumn = kind === "page" ? "page_id" : "project_id";
      const opType = kind === "page" ? "create_page" : "create_space";
      const intentField = kind === "page" ? "$.pageId" : "$.projectId";
      const receiptField = kind === "page" ? "$.page_id" : "$.space_id";
      const rows = storage.sql
        .exec<{ state: string }>(`SELECT state FROM ${table} WHERE ${idColumn} = ?`, id)
        .toArray();
      if (!rows.length || rows[0].state !== "pending") return false;
      const operations = storage.sql
        .exec<OrgOperationRow>(
          `SELECT * FROM operations WHERE op_type = ? AND
             CASE WHEN json_valid(result_json) THEN
               COALESCE(json_extract(result_json, ?), json_extract(result_json, ?))
             END = ?`,
          opType,
          intentField,
          receiptField,
          id,
        )
        .toArray();
      // A completed receipt or installed route is not an abandoned creation.
      if (
        operations.some(
          (op) =>
            op.state === "completed" ||
            op.state === "superseded" ||
            (kind === "project" &&
              asObject(JSON.parse(op.result_json ?? "{}")).routeRegistered === true),
        )
      )
        return false;
      storage.sql.exec(`DELETE FROM ${table} WHERE ${idColumn} = ? AND state = 'pending'`, id);
      for (const operation of operations) deleteOperation(storage, operation.op_key);
      return true;
    });
  }

  /**
   * Sweep stale `pending` Pages/Projects and `deleting` Projects left behind by
   * mid-flight crashes or abandoned retries by probing each Page DO's settled
   * `/internal/lifecycle-state`.
   */
  async alarm(): Promise<void> {
    await this.ready;
    const doOrgId = this.orgId();
    await this.queue(async () => {
      const pagesBinding = this.env.PAGES;
      if (!pagesBinding) {
        await this.scheduleSweepIfNeeded(ORG_CATALOG_SWEEP_RETRY_MS);
        return;
      }
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      let quotaChanged = false;

      const probeLifecycle = async (
        pageId: string,
      ): Promise<{ state: string; revision?: number; trashed_at?: string } | null> => {
        try {
          const res = await pagesBinding.getByName(pageId).fetch(
            new Request("https://pages.internal/internal/lifecycle-state", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({}),
            }),
          );
          if (!res.ok) {
            await res.body?.cancel();
            return null;
          }
          const body = asObject(await res.json());
          return {
            state: typeof body.state === "string" ? body.state : "unknown",
            ...(typeof body.revision === "number" ? { revision: body.revision } : {}),
            ...(typeof body.trashed_at === "string" ? { trashed_at: body.trashed_at } : {}),
          };
        } catch (error) {
          logFailure(error, "org-catalog-alarm-probe");
          return null;
        }
      };

      // 1. Unsettled pending Pages
      const pendingPages = this.ctx.storage.sql
        .exec(
          "SELECT page_id, updated_at FROM pages WHERE state = 'pending' ORDER BY updated_at, page_id LIMIT 50",
        )
        .toArray() as Array<{ page_id: string; updated_at: string }>;
      for (const row of pendingPages) {
        try {
          const settled = await probeLifecycle(row.page_id);
          if (!settled) continue;
          if (settled.state === "missing") {
            quotaChanged = this.releaseMissingCreation("page", row.page_id) || quotaChanged;
          } else if (settled.state === "active") {
            this.ctx.storage.sql.exec(
              "UPDATE pages SET state = 'active', updated_at = ? WHERE page_id = ? AND state = 'pending'",
              nowIso,
              row.page_id,
            );
          } else if (settled.state === "trashed") {
            const nextRev =
              typeof settled.revision === "number" && Number.isSafeInteger(settled.revision)
                ? settled.revision
                : 1;
            this.ctx.storage.sql.exec(
              `UPDATE pages
               SET state = 'trashed',
                   parent_id = NULL,
                   trashed_at = ?,
                   lifecycle_revision = MAX(lifecycle_revision, ?),
                   updated_at = ?
               WHERE page_id = ? AND state = 'pending'`,
              settled.trashed_at ?? nowIso,
              nextRev,
              nowIso,
              row.page_id,
            );
            quotaChanged = true;
          }
        } finally {
          this.ctx.storage.sql.exec(
            "UPDATE pages SET updated_at = ? WHERE page_id = ? AND state = 'pending' AND updated_at = ?",
            nowIso,
            row.page_id,
            row.updated_at,
          );
        }
      }

      // 2. Unsettled pending Projects
      const pendingProjects = this.ctx.storage.sql
        .exec(
          "SELECT project_id, document_id, created_at, updated_at FROM projects WHERE state = 'pending' ORDER BY updated_at, project_id LIMIT 50",
        )
        .toArray() as Array<{
        project_id: string;
        document_id: string;
        created_at: string;
        updated_at: string;
      }>;
      for (const row of pendingProjects) {
        try {
          const settled = await probeLifecycle(row.document_id);
          if (!settled) continue;
          if (settled.state === "missing") {
            const hasChild = this.ctx.storage.sql
              .exec("SELECT 1 FROM pages WHERE project_id = ? LIMIT 1", row.project_id)
              .toArray();
            if (hasChild.length === 0) {
              quotaChanged = this.releaseMissingCreation("project", row.project_id) || quotaChanged;
            }
          } else if (settled.state === "active") {
            if (!this.env.DB) continue;
            try {
              await registerOrgProjectRoute(this.env.DB, {
                projectId: row.project_id,
                orgId: doOrgId,
                createdAt: row.created_at,
              });
            } catch (error) {
              logFailure(error, "org-catalog-alarm-route");
              continue;
            }
            this.ctx.storage.sql.exec(
              "UPDATE projects SET state = 'active', updated_at = ? WHERE project_id = ? AND state = 'pending'",
              nowIso,
              row.project_id,
            );
          }
        } finally {
          this.ctx.storage.sql.exec(
            "UPDATE projects SET updated_at = ? WHERE project_id = ? AND state = 'pending' AND updated_at = ?",
            nowIso,
            row.project_id,
            row.updated_at,
          );
        }
      }

      // 3. Unsettled deleting Projects
      const deletingProjects = this.ctx.storage.sql
        .exec(
          `SELECT p.project_id, p.document_id, p.deletion_id, o.op_key, o.updated_at AS op_updated_at
           FROM projects p JOIN operations o ON o.op_type = 'delete_project'
             AND o.state IN ('reserved', 'forwarded')
             AND CASE WHEN json_valid(o.result_json) THEN json_extract(o.result_json, '$.deletionId') END = p.deletion_id
           WHERE p.state = 'deleting' ORDER BY o.updated_at, o.op_key LIMIT 50`,
        )
        .toArray() as Array<{
        project_id: string;
        document_id: string;
        deletion_id: string | null;
        op_key: string;
        op_updated_at: string;
      }>;
      for (const row of deletingProjects) {
        try {
          const settled = await probeLifecycle(row.document_id);
          if (!settled) continue;
          if (settled.state === "deleted" && row.deletion_id) {
            if (!this.env.DB) continue;
            try {
              const route = await tombstoneOrgProjectRoute(this.env.DB, {
                projectId: row.project_id,
                orgId: doOrgId,
                deletedAt: nowIso,
              });
              if (!route.tombstoned || !route.row?.deleted_at) continue;
              const result = recoverOrgProjectDeletion(this.projectsHost(doOrgId), {
                projectId: row.project_id,
                documentId: row.document_id,
                deletionId: row.deletion_id,
                contentState: settled.state,
                deletedAt: route.row.deleted_at,
              });
              if (result === "completed") quotaChanged = true;
            } catch (error) {
              logFailure(error, "org-catalog-alarm-tombstone");
              continue;
            }
          }
        } finally {
          this.ctx.storage.sql.exec(
            "UPDATE operations SET updated_at = ? WHERE op_key = ? AND state IN ('reserved', 'forwarded') AND updated_at = ?",
            nowIso,
            row.op_key,
            row.op_updated_at,
          );
        }
      }

      // 4. Unsettled Page lifecycle intents (delete_page, restore_page, purge_page)
      const lifecycleOps = this.ctx.storage.sql
        .exec<OrgOperationRow>(
          `SELECT * FROM operations WHERE op_type IN ('delete_page', 'restore_page', 'purge_page')
           AND state IN ('reserved', 'forwarded') ORDER BY updated_at, op_key LIMIT 10`,
        )
        .toArray();
      for (const operation of lifecycleOps) {
        try {
          if (await recoverOrgPageLifecycle(this.projectsHost(doOrgId), operation)) continue;
        } catch (error) {
          logFailure(error, "org-catalog-page-recovery");
        }
        // Rotate unresolved intents behind other work on the next alarm tick.
        this.ctx.storage.sql.exec(
          "UPDATE operations SET updated_at = ? WHERE op_key = ? AND state IN ('reserved', 'forwarded') AND updated_at = ?",
          nowIso,
          operation.op_key,
          operation.updated_at,
        );
      }

      if (quotaChanged) this.scheduleQuotaSync(doOrgId);
      await this.scheduleSweepIfNeeded(ORG_CATALOG_SWEEP_RETRY_MS);
    });
  }

  /** Host context passed to modular Project operation handlers. */
  private projectsHost(orgId: string): OrgProjectsHostContext {
    return {
      env: this.env,
      storage: this.ctx.storage,
      orgId,
      now: this.now,
      waitUntil: (promise) => {
        if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(promise);
        else void promise;
      },
      scheduleQuotaSync: (id) => this.scheduleQuotaSync(id),
      scheduleSweep: () => this.armSweep(),
    };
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
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");

      const doOrgId = this.orgId();
      if (path === "/internal/catalog") {
        return await this.handleCatalog(request, doOrgId);
      }

      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");

      const body = asObject(await readJson(request));
      if (body.org_id !== undefined && body.org_id !== null) {
        const requestedOrgId = normalizeOrgId(body.org_id);
        if (!requestedOrgId) throw new HttpError(400, "Invalid org_id", "invalid_org_id");
        if (requestedOrgId !== doOrgId)
          throw new HttpError(403, "Organization mismatch", "org_mismatch");
      }

      // Read lane (never stalls behind multi-DO write sagas)
      if (path === "/internal/creation-check") return this.handleCreationCheck(doOrgId, body);
      if (path === "/internal/location") return this.handleLocation(doOrgId, body);
      if (path === "/internal/page-breadcrumbs")
        return handlePageBreadcrumbs(this.projectsHost(doOrgId), body);
      if (path === "/internal/project-content")
        return handleProjectContent(this.projectsHost(doOrgId), body);
      if (path === "/internal/quota-sync") return await this.handleQuotaSync(doOrgId);

      // Write lane (serialized per OrgCatalog DO)
      if (path === "/internal/projection")
        return await this.queue(() => this.handleProjection(body));
      if (path === "/internal/content-activity")
        return await this.queue(() => this.handleContentActivity(body));

      throw new HttpError(404, "Not found");
    } catch (error) {
      return errorResponse(error, "org-catalog");
    }
  }

  private async handleCatalog(request: Request, doOrgId: string): Promise<Response> {
    const identity = await authenticate(request, this.env);
    const body = asObject(await readJson(request));
    if (body.org_id !== undefined && body.org_id !== null) {
      const requestedOrgId = normalizeOrgId(body.org_id);
      if (!requestedOrgId) throw new HttpError(400, "Invalid org_id", "invalid_org_id");
      if (requestedOrgId !== doOrgId)
        throw new HttpError(403, "Organization mismatch", "org_mismatch");
    }
    const operation = typeof body.operation === "string" ? body.operation : "";
    const args = asObject(body.arguments);
    const host = this.projectsHost(doOrgId);
    const run = async (): Promise<Response> => {
      if (operation === "get_space") return handleOrgGetSpace(host, identity, args);
      if (operation === "list_spaces") return await handleOrgListSpaces(host, identity, args);
      if (operation === "get_project_access")
        return await handleOrgGetProjectAccess(host, identity, args);
      if (operation === "create_space")
        return await handleOrgCreateSpace(host, request, identity, args, body.org_quota);
      if (operation === "update_space")
        return await handleOrgUpdateSpace(host, request, identity, args);
      if (operation === "manage_project_access")
        return await handleOrgManageProjectAccess(host, identity, args);
      if (operation === "delete_project")
        return await handleOrgDeleteSpace(host, request, identity, args);
      if (operation === "list_pages") return await handleOrgListPages(host, identity, args);
      if (operation === "create_page")
        return await handleOrgCreatePage(host, request, identity, args, body.org_quota);
      if (operation === "delete_page" || operation === "restore_page" || operation === "purge_page")
        return await handleOrgLifecyclePage(
          host,
          request,
          identity,
          operation,
          args,
          body.org_quota,
        );
      if (operation === "move_page") return await handleOrgMovePage(host, identity, args);
      throw new HttpError(404, "Unknown catalog operation");
    };
    try {
      // Read-only catalog operations bypass the serialized write queue.
      if (READ_CATALOG_OPS.has(operation)) return await run();
      return await this.queue(async () => {
        try {
          // A crash cannot run the finally block that schedules the sweep.
          if (
            [
              "create_page",
              "create_space",
              "delete_page",
              "restore_page",
              "delete_project",
            ].includes(operation) ||
            (operation === "purge_page" && args.action !== "preview")
          )
            await this.armSweep();
          return await run();
        } finally {
          await this.scheduleSweepIfNeeded().catch((err) => logFailure(err, "org-catalog-sweep"));
        }
      });
    } catch (error) {
      if (PROJECT_TARGETED_OPS.has(operation)) {
        return orgProjectHomeError(this.ctx.storage, args.space_id, error);
      }
      if (PAGE_LIFECYCLE_OPS.has(operation)) {
        return orgPageHomeError(this.ctx.storage, args.page_id, error);
      }
      throw error;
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
