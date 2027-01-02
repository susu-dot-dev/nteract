import { LISTING_FENCE, memberListingEnabled } from "./member-listing.ts";
import {
  agentAllowsLifecycle,
  isUnconditionalPageOwner,
  pageAccess,
  type AccessMetadata,
} from "./access.ts";
import { normalizeOrgId } from "./quota-rule-match.ts";
import { PermissionDenied, projectPolicyUnavailable, type DocumentPolicy } from "./policy.ts";
import { timingFor, withOpenTiming } from "./server-timing.ts";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import type { HostEnv } from "./host-env.ts";
import type { ActiveNodes } from "./active-nodes.ts";
import { pageDocument, commentsDocument } from "./page-document.ts";
import { isMap, readView, type ViewRecordDoc } from "../model/view-record.ts";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { validateCreateInput } from "./page-request.ts";
import { standardImports } from "../shared/widget-imports.ts";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.ts";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  insertedAssets,
  insertedViews,
} from "../model/page.ts";
import { atOperation, refusingOperation, withRefusal } from "../model/edit-refusals.ts";
import { insertOperation } from "../model/node-registry.ts";
import { commentThreads } from "../model/comments-doc.ts";
import { listSources, readSource } from "../model/sources-doc.ts";
import { boundVersion } from "../model/view-doc.ts";
import { DATAFRAME_MEDIA_TYPES } from "../shared/dataset-assets.ts";
import { commentsDocUuid, commentsDocumentId, derivedDocumentId } from "./comments-store.ts";
import { MEMBER_FORMATS, pageDocuments, recordDocumentFormats } from "../model/document-types.ts";
import { readTargets, writeTargets } from "../model/agent-presence.ts";
import { assertDocumentLimits, assertIntentSize } from "../model/limits.ts";
import { flushUsage } from "./usage-store.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import {
  ASSET_AUTHORIZE_PATH,
  ASSET_UPLOAD_OPERATION,
  UPLOAD_CREDENTIAL,
  uploadSource,
  issueAssetUpload,
  uploaderEditUntil,
  uploadRefusal,
} from "./asset-uploads.ts";
import { assetReadArguments } from "./asset-reads.ts";
import { DOWNLOAD_AUTHORIZE_PATH, issueAssetDownload } from "./asset-downloads.ts";
import { RENDER_HOST_PATHS, RENDER_SYNC_PATH } from "./render-links.ts";
import { applyCommentRewrites, moveComments } from "../model/move-nodes.ts";
import { titleLengthWarning } from "../model/title-length-warning.ts";
import { openingTitleWarning } from "../model/title-warning.ts";
import { listStartWarning } from "../model/list-start-warning.ts";
import { mermaidSyntaxWarnings } from "../model/mermaid-warning.ts";
import { pagePreview } from "../model/page-preview.ts";
import { pageCard } from "../model/page-card.ts";
import { currentSnapshots, saveViewSnapshot } from "./view-snapshots.ts";
import {
  requireAccessActionScope,
  requireAccessInspection,
  requireWrite,
  HttpError,
  errorResponse,
  logFailure,
  json,
} from "./auth.ts";
import { incompleteHistory } from "./history-admission.ts";
import { revisionClock, validNonce } from "./operation-journal.ts";
import { headsFor, revisionPlan } from "./revisions.ts";
import type { HOST_SENDER_ID, PlainSync } from "./plain-sync.ts";
import { ADMISSION_ROUTES, admissionErrorResponse } from "./admission-reasons.ts";
import type { ProjectLease } from "./project-lease.ts";
import {
  COMMENTS_DOC,
  PAGE_DOC,
  documentMutation,
  fingerprint,
  operationKey,
} from "./mutations.ts";
import { proposeSharingMutation, sharingProjection } from "./sharing.ts";
import { pageState } from "./access.ts";
import { memberRow } from "./authz.ts";
import { PREVIEW_READ, PREVIEW_MANAGE, publicationHost } from "./published-preview.ts";
import type { ContentActivity } from "./content-activity.ts";
import type { PageCardWriter } from "./page-card-writer.ts";
import { searchIndexEnabled } from "./search-gate.ts";
import { searchRecipients } from "./search-push.ts";
import type { SearchPushWriter } from "./search-push-writer.ts";
import type { CommentInboxWriter } from "./comment-inbox-writer.ts";
import {
  CARD_IMAGE_REVISION_KEY,
  CardImageGuard,
  authorizeCardImageUpload,
  cardImageRefusal,
} from "./card-images.ts";
import { validPageId } from "./registration.ts";
import { DatasetCopyRequired, checkHintedAssets, copyRequiredResponse } from "./dataset-copies.ts";
import { SourceCopyRequired, sourceCopyRequiredResponse } from "./source-copies.ts";
import {
  resolveInheritedAccess,
  type ProjectAccessEnv,
  LISTING_HEADER,
  type ListingProject,
  type ProjectAccessSnapshot,
} from "./project-access.ts";
import { spaceNotFound } from "./spaces.ts";
import { AfterQueue } from "./serial-queue.ts";
import { BLOCK_STATS_ROUTE, blockStatsEnabled } from "./block-stats.ts";
import { readTool } from "./tool-reads.ts";
import type { RoomReadProjection } from "../model/room-read-projection.ts";
import { readChangesTool } from "./tool-changes.ts";
import { changeHistory } from "../model/read-changes.ts";
import { resolveWriters } from "./host-writers.ts";
import { ACTIVITY_LIMITS, type PageActivity } from "./page-activity.ts";
import type { PageReferenceStore } from "./page-reference-store.ts";
import { attachToolAuthorProfiles } from "./tool-author-display.ts";
import {
  actorPairKey,
  memberProfileDisclosed,
  parseSubjectProfileRequest,
  tryReadUserProfile,
} from "./profile-display.ts";
import type { UserProfile } from "../model/profile-subject.ts";
import { discussionOf, publicTrash } from "./trash.ts";
import {
  type LifecycleResponse,
  type PageLifecycleState,
  pageLifecycle,
} from "./page-lifecycle.ts";
import { LINK_PREVIEW_PATH } from "./link-previews.ts";
import type { TitleProjectionState } from "./title-projection.ts";
import { publicIdentity } from "./gateway.ts";
import {
  readLifecycleReceiptOrDeletion,
  settleRecordedPurge,
  type PageLifecycleHost,
} from "./page-lifecycle-host.ts";
import {
  ASSET_CHECKS,
  CONTENT_IMPACT_PATH,
  LIFECYCLE_OPERATIONS,
  RECORD_ROUTES,
  catalogAnswer,
  firstBlockAddresses,
  formatsReported,
  searchSyncBody,
} from "./host-support.ts";
import {
  type HostHandle,
  type LifecycleContext,
  type PageCreationIntent,
  type PageHostRecord,
  type PageIdentity,
  type PageToolCall,
  type PendingLifecycle,
  type PreparedAccess,
  type SocketTerms,
  creationReference,
  loadedPageValue,
  pageArguments,
  trashedMetadata,
} from "./page-host-types.ts";

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;

function withLiveDisplayName<T extends { displayName?: string }>(
  identity: T,
  profile: UserProfile | null,
): T {
  if (!profile) return identity;
  const liveName = profile.displayName?.trim();
  const displayName = liveName ? liveName.slice(0, 256) : "Collaborator";
  return displayName === identity.displayName ? identity : { ...identity, displayName };
}

async function pageToolCall(request: Request): Promise<PageToolCall> {
  const input = await pageArguments(request);
  if (typeof input.operation !== "string") throw new HttpError(400, "Page operation required");
  if (input.arguments != null && !isMap(input.arguments))
    throw new HttpError(400, "Page operation arguments must be an object");
  return { ...input, operation: input.operation, arguments: input.arguments ?? undefined };
}

const LIFECYCLE_ROUTES: Readonly<Record<string, keyof typeof LIFECYCLE_OPERATIONS | undefined>> = {
  "/internal/trash": "trash",
  "/internal/restore": "restore",
  "/internal/purge": "purge",
};

type SelectionAnchor = import("../model/comments.ts").SelectionAnchor;

// Only receipts recorded by the old two-write move protocol include this plan.
function isReanchorPlan(
  value: unknown,
): value is { rewrites: [string, SelectionAnchor][]; detached: string[] } {
  const endpoint = (v: unknown) =>
    isMap(v) &&
    typeof v.blockId === "string" &&
    typeof v.textObjectId === "string" &&
    typeof v.relativePositionBase64 === "string";
  const pair = (v: unknown) =>
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[0] === "string" &&
    isMap(v[1]) &&
    v[1].kind === "selection" &&
    endpoint(v[1].head) &&
    endpoint(v[1].anchor) &&
    (v[1].quote === undefined || typeof v[1].quote === "string");
  return (
    isMap(value) &&
    Array.isArray(value.rewrites) &&
    value.rewrites.every(pair) &&
    Array.isArray(value.detached) &&
    value.detached.every((id: unknown) => typeof id === "string")
  );
}

export interface PageRouterHost {
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly ready: Promise<void>;
  readonly metadata: PageHostRecord | undefined;
  readonly handle?: HostHandle;
  readonly commentsHandle?: HostHandle;
  readonly commentsUuid?: string;
  readonly sourcesUuid?: string;
  readonly stateUuid?: string;
  readonly plain?: PlainSync;
  readonly policy?: DocumentPolicy;
  readonly serverSenderId?: typeof HOST_SENDER_ID;
  readonly pendingLifecycle?: PendingLifecycle;
  readonly pendingAccess: PageHostRecord | undefined;
  readonly recoveryBlocked: { code: string; pending: boolean; message: string } | undefined;
  readonly titleProjection: TitleProjectionState | undefined;
  readonly contentActivity?: ContentActivity;
  readonly pageCard?: PageCardWriter | null;
  readonly searchPush?: SearchPushWriter | null;
  readonly commentInbox?: CommentInboxWriter | null;
  readonly activeNodes?: ActiveNodes;
  readonly readProjection: RoomReadProjection;
  cardDueWanted?: boolean;
  cardImageGuard?: CardImageGuard;
  linkPreviewResponse(request: Request): Promise<Response>;
  pagePolicyResponse(request: Request): Promise<Response>;
  hasOpenSyncSockets(): boolean;
  documentReady(): Promise<void>;
  ensureRehydrated(): Promise<void>;
  renewProjectLease(): Promise<number | null>;
  ensureProjectLease(): ProjectLease;
  scheduleNextAlarm(options?: { throwOnError?: boolean }): Promise<void>;
  reportBlockStats(): Promise<void>;
  removeFromSearchIndexes(): Promise<void>;
  hasTitleDrift(): boolean;
  offerListing(): Promise<boolean | undefined>;
  withdrawListing(): Promise<void>;
  withdrawListingOnQueue(socket?: boolean): Promise<void>;
  prepareListingSocket(): Promise<void>;
  parentListing(request: Request, identity: PageIdentity): ListingProject | undefined;
  catalogFromRecord(request: Request, listing?: unknown): Promise<Response | null>;
  deliverTitleProjection(): Promise<void>;
  settleLifecycle(): Promise<void>;
  lifecycleState(): PageLifecycleState;
  lifecycleReply(
    replyFromMachine: LifecycleResponse | undefined,
    context?: LifecycleContext,
  ): Promise<Response>;
  lifecycleCurrent(): Record<string, unknown>;
  acceptTombstone(): Promise<Response>;
  identify(request: Request, listing?: unknown): Promise<PageIdentity>;
  installAccess(metadata: PageHostRecord): Promise<void>;
  register(request: Request, identity: PageIdentity): Promise<Response>;
  requireDelegatedCreation(
    owner: unknown,
    pageId: unknown,
    identity: PageIdentity,
  ): Promise<unknown>;
  requireOrgCreation(
    orgId: unknown,
    pageId: unknown,
    identity: PageIdentity,
  ): Promise<import("./page-tools.ts").OrgCreationPin>;
  finishCreation(intent: PageCreationIntent): Promise<void>;
  flush(): Promise<void>;
  createdReply(
    receipt: Record<string, unknown> & { heads?: string[]; revision?: unknown },
  ): Promise<Record<string, unknown>>;
  initializeRepo(metadata: PageHostRecord): Promise<void>;
  disclosesDeletion(principal: string | null | undefined, metadata?: PageHostRecord): boolean;
  hiddenRefusal(identity: PageIdentity, admissionRoute: boolean): unknown;
  formatRefusal(): unknown;
  loadDocument(): Promise<void>;
  lifecycle(
    request: Request,
    identity: PageIdentity,
    operation: keyof typeof LIFECYCLE_OPERATIONS,
  ): Promise<Response>;
  deletedRefusal(identity: PageIdentity, admissionRoute: boolean): unknown;
  loadComments(): Promise<void>;
  commentsView(): ReturnType<HostHandle["doc"]> | undefined;
  repairIndex(): Promise<void>;
  render(request: Request, identity: PageIdentity): Promise<Response>;
  writeSources(
    request: Request,
    identity: PageIdentity,
    body: PageToolCall,
  ): Promise<Record<string, unknown> | undefined>;
  cacheTitle(identity?: Partial<CompactIdentity> | null): void;
  projectAccessForCaller(identity?: object | null): ProjectAccessSnapshot | null;
  projectAccessResolutionUnavailable?(identity?: object | null): boolean;
  enforcedMetadata?(identity?: Partial<CompactIdentity> | null): AccessMetadata;
  projectUnavailable?(identity?: object | null): boolean;
  inheritedPartial(identity?: object | null): boolean;
  refreshProjectAccessFor(
    identity: object,
    metadata: PageHostRecord,
    options?: { spaceDeletionId?: string },
  ): Promise<void>;
  pageTitle(): unknown;
  pageReferences(): PageReferenceStore;
  catalogContentTime(): string | null;
  enqueue(request: Request, prepared?: PreparedAccess): Promise<Response>;
  observeMemberName(identity: PageIdentity): Promise<void>;
  sourcesView(): ReturnType<HostHandle["doc"]> | undefined;
  stateDoc(): import("../model/view-state-doc.ts").ViewStateDoc | undefined;
  mutateViewState(
    identity: PageIdentity,
    request: import("../model/view-state-doc.ts").StatePatchRequest,
  ): Promise<unknown>;
  writeViewState(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  viewDocumentIds(): Record<string, string>;
  profiles(): Record<string, unknown>;
  actorSnapshot(): Record<string, unknown>;
  activityState(): PageActivity;
  connect(request: Request, identity: PageIdentity, terms?: SocketTerms): Response;
  waitForHeads(heads: unknown, declared?: unknown, target?: HostHandle): Promise<void>;
  renderLink(identity: PageIdentity, args: Record<string, unknown>): Promise<unknown>;
  datasetSummary(
    assetId: string,
  ): ReturnType<NonNullable<import("./tool-reads.ts").ReadToolOptions["datasetSummary"]>>;
  sourceText(
    assetId: string,
    maxBytes: number,
  ): ReturnType<NonNullable<import("./tool-reads.ts").ReadToolOptions["sourceText"]>>;
  viewReads(): NonNullable<import("./tool-reads.ts").ReadToolOptions["views"]>;
  revisionTable(): NonNullable<import("./tool-reads.ts").ReadToolOptions["revisions"]>;
  publishAgentPresence(
    identity: PageIdentity,
    type: "read" | "write",
    targetsOf: (
      doc: ReturnType<typeof pageDocument>,
    ) => import("../model/agent-presence.ts").AgentPresenceTarget[],
    observedHeads?: string[],
  ): void;
  writeComment(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  tagArgument(args?: Record<string, unknown>): string;
  writeTag(adding: boolean, identity: PageIdentity, pageId: string, tag: string): Promise<unknown>;
  agentRefusal(caught: unknown): Promise<unknown>;
  writeView(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  viewDoc(viewId: string): ReturnType<HostHandle["doc"]> | undefined;
  storedViewIds(): Promise<string[]>;
  armCardDue(now?: number): Promise<void>;
}

// Preparing a large report should cost at most one snapshot lookup.
// The actual open still checks every view against its current inputs.
function firstPreviewView(nodes: unknown[]): string | undefined {
  for (const node of nodes) {
    if (!Array.isArray(node)) continue;
    const [tag, attrs, ...children] = node;
    if (tag === "figure" && isMap(attrs) && typeof attrs["data-view"] === "string")
      return attrs["data-view"];
    const nested = firstPreviewView(children);
    if (nested) return nested;
  }
  return undefined;
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const hasActiveProjectAccess = (
  project: ProjectAccessSnapshot | null | undefined,
  now: number = Date.now(),
): project is ProjectAccessSnapshot =>
  Boolean(project && project.lifecycle === "active" && project.valid_until > now);

/**
 * Admit only principals and verified `(principal, actorId)` pairs that are the
 * caller, the Page or Project owner, or have live presence/activity, historical
 * references, comments, sources, views, or document history here. Membership
 * alone is evidence only for a caller who can see the member list, and only for
 * rows that list discloses: a grant must not reveal more than the sharing
 * response (profile-display.ts).
 */
async function admitSubjectProfiles(
  host: PageRouterHost,
  request: Request,
  identity: PageIdentity,
): Promise<{
  principals: string[];
  actors: Array<{ principal: string; actorId: string }>;
}> {
  const { principals, actors } = parseSubjectProfileRequest(await pageArguments(request));
  const wanted = new Set<string>(principals);
  const pairs = new Map<string, { principal: string; actorId: AgentId }>();
  for (const pair of actors) {
    const actorId = normalizeReadAgentId(pair.actorId);
    if (actorId)
      pairs.set(actorPairKey(pair.principal, actorId), { principal: pair.principal, actorId });
  }
  const admittedUsers = new Set<string>();
  const admittedActors = new Map<string, { principal: string; actorId: string }>();
  const admitPrincipal = (principal: unknown) => {
    if (typeof principal === "string" && wanted.has(principal)) admittedUsers.add(principal);
  };
  const canSeeMembers =
    loadedPageValue(host.policy, "access policy").account(identity).canManageAccess === true;
  const admitAclMembers = (members: Record<string, unknown> | null | undefined) => {
    if (!canSeeMembers || !isMap(members)) return;
    for (const principal of Object.keys(members)) {
      if (!wanted.has(principal) || admittedUsers.has(principal)) continue;
      const row = memberRow(members, principal);
      if (row && row.role !== "none" && memberProfileDisclosed(members[principal]))
        admittedUsers.add(principal);
    }
  };
  const admitProjectAccess = (project: ProjectAccessSnapshot | null | undefined): boolean => {
    if (!hasActiveProjectAccess(project)) return false;
    admitAclMembers(project.members);
    for (const subject of project.relations?.owner ?? []) {
      if (subject.type === "user") admitPrincipal(subject.id);
    }
    return true;
  };
  const admit = (value: unknown) => {
    if (!isMap(value) || typeof value.principal !== "string") return;
    if (wanted.has(value.principal)) admittedUsers.add(value.principal);
    const actorId = isMap(value.actor) ? normalizeReadAgentId(value.actor.id) : null;
    const key = actorId && actorPairKey(value.principal, actorId);
    if (actorId && key && pairs.has(key)) {
      admittedActors.set(key, { principal: value.principal, actorId });
    }
  };
  const complete = () => wanted.size === admittedUsers.size && pairs.size === admittedActors.size;
  const result = () => ({
    principals: [...admittedUsers].sort(),
    actors: [...admittedActors.values()].sort(
      (a, b) => compareStrings(a.principal, b.principal) || compareStrings(a.actorId, b.actorId),
    ),
  });
  if (complete()) return result();

  admitPrincipal(identity.principal);
  admitPrincipal(host.metadata?.owner);
  admitAclMembers(host.metadata?.acl?.members);
  if (complete()) return result();

  let unavailable = false;
  try {
    for (const profile of Object.values(host.profiles())) admit(profile);
  } catch {
    unavailable = true;
  }
  try {
    const activity = host.activityState().snapshot();
    for (const entry of [...activity.agents, ...activity.progress, ...activity.thread_activity]) {
      admit(entry);
    }
  } catch {
    unavailable = true;
  }
  let hasFreshProjectAccess = false;
  if (wanted.size > admittedUsers.size) {
    try {
      hasFreshProjectAccess = admitProjectAccess(host.projectAccessForCaller?.(identity));
      if (host.projectAccessResolutionUnavailable?.(identity)) unavailable = true;
    } catch {
      unavailable = true;
    }
  }
  if (complete()) return result();

  // This private historical set is evidence for a requested lookup, not an
  // access grant. Page access was checked before entering this function.
  try {
    const historical = await host.pageReferences().intersect({
      people: [...wanted].filter((principal) => !admittedUsers.has(principal)),
      agents: [...pairs.entries()]
        .filter(([key]) => !admittedActors.has(key))
        .map(([, { principal, actorId }]) => ({ principal, agentId: actorId })),
    });
    for (const principal of historical.people) admittedUsers.add(principal);
    for (const { principal, agentId } of historical.agents)
      admittedActors.set(actorPairKey(principal, agentId), { principal, actorId: agentId });
  } catch {
    unavailable = true;
  }
  if (complete()) return result();

  // For the Page owner/creator, identify() skips refreshing Project access when
  // ownership grants access unconditionally. Refresh lazily when no fresh
  // Project snapshot was already consulted and principals remain unadmitted.
  if (
    wanted.size > admittedUsers.size &&
    !hasFreshProjectAccess &&
    host.metadata &&
    isUnconditionalPageOwner(
      host.metadata,
      identity.principal,
      Boolean("actor" in identity && identity.actor?.id),
    ) &&
    typeof host.refreshProjectAccessFor === "function"
  ) {
    try {
      await host.refreshProjectAccessFor(identity, host.metadata);
      admitProjectAccess(host.projectAccessForCaller?.(identity));
      if (host.projectAccessResolutionUnavailable?.(identity)) unavailable = true;
    } catch {
      unavailable = true;
    }
    if (complete()) return result();
  }

  try {
    await host.loadComments();
    const comments = host.commentsView();
    if (!comments && host.commentsUuid) unavailable = true;
    for (const thread of Object.values(commentThreads(comments))) {
      for (const message of Object.values(thread.messages)) {
        if (!message.deletedAt) admit(message.author);
      }
    }
  } catch {
    unavailable = true;
  }
  if (complete()) return result();

  try {
    const sources = host.sourcesView();
    if (
      !sources &&
      Object.hasOwn(recordDocumentFormats(host.metadata ?? {}) ?? {}, "pages.sources")
    )
      unavailable = true;
    if (sources?.sources !== undefined && !isMap(sources.sources)) unavailable = true;
    const entries = isMap(sources?.sources) ? sources.sources : {};
    for (const [sourceId, entry] of Object.entries(entries)) {
      if (isMap(entry) && entry.deleted === true) continue;
      try {
        const source = readSource(sources, sourceId);
        admit(source.producer.by);
        for (const state of source.history) admit(state.by);
      } catch {
        unavailable = true;
      }
    }
  } catch {
    unavailable = true;
  }
  if (complete()) return result();

  let viewIds: string[] = [];
  try {
    viewIds = Object.keys(host.viewDocumentIds());
  } catch {
    unavailable = true;
  }
  for (const viewId of viewIds) {
    try {
      const doc = host.viewDoc(viewId) as unknown as ViewRecordDoc | undefined;
      if (!doc) unavailable = true;
      else {
        const view = readView(doc, viewId);
        if (view) admit(view.producer.by);
        else unavailable = true;
      }
    } catch {
      unavailable = true;
    }
  }
  if (complete()) return result();

  // A stored writer or actor claim alone is not evidence of a Page edit.
  // Resolve only changes present in the loaded document, within the same
  // bound used for change attribution. Missing legacy writer records are not
  // evidence, but a failed or skipped scan cannot establish absence.
  if (host.handle && host.plain) {
    try {
      const history = changeHistory(pageDocument(host.handle.doc()), []);
      if (history?.changes) {
        const plain = host.plain;
        const changes = history.changes;
        // Resolve distinct writers in batches starting with the newest, and
        // stop once every requested reference is admitted. A failed batch is
        // retried individually so another writer can still establish a match.
        const candidates = new Map<string, (typeof changes)[number]>();
        for (let index = changes.length - 1; index >= 0; index--) {
          const change = changes[index];
          const hosted = plain.hostActorPrefix && change.actor.startsWith(plain.hostActorPrefix);
          const key = hosted ? `host:${change.author ?? ""}` : `sync:${change.actor}`;
          if (!candidates.has(key)) candidates.set(key, change);
        }
        const distinct = [...candidates.values()];
        const writerContext = {
          storage: host.ctx.storage,
          prefix: plain.hostActorPrefix,
          claim: (actor: string) => plain.claim(actor),
        };
        for (let offset = 0; offset < distinct.length; offset += 16) {
          const batch = distinct.slice(offset, offset + 16);
          try {
            const writerOf = await resolveWriters(writerContext, batch);
            for (const change of batch) admit(writerOf(change));
          } catch {
            for (const change of batch) {
              try {
                const writerOf = await resolveWriters(writerContext, [change]);
                admit(writerOf(change));
              } catch {
                unavailable = true;
              }
              if (complete()) break;
            }
          }
          if (complete()) break;
        }
      } else unavailable = true;
    } catch {
      unavailable = true;
    }
  } else unavailable = true;
  if (!complete() && unavailable)
    throw new HttpError(
      503,
      "Page profile evidence is temporarily unavailable",
      "profile_unavailable",
    );
  return result();
}

export async function run(
  host: PageRouterHost,
  request: Request,
  prepared?: PreparedAccess,
): Promise<Response | AfterQueue<Response>> {
  const url = new URL(request.url);
  const admissionRoute = ADMISSION_ROUTES.includes(url.pathname);
  let admissionIdentity: PageIdentity | undefined;
  try {
    await timingFor(request).measure("start", () => host.ready);
    // A link preview's check (link-previews.ts) never reaches the code
    // below: it records no usage, claims no invitation, writes no
    // projection or Catalog entry, and boots only for a reader it admitted.
    if (url.pathname === LINK_PREVIEW_PATH) return await host.linkPreviewResponse(request);
    if (url.pathname === "/internal/page/policy") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
      return await host.pagePolicyResponse(request);
    }
    if ([PREVIEW_READ, PREVIEW_MANAGE].includes(url.pathname))
      return await publicationHost(host, request);
    if (url.pathname === "/internal/project-access-changed") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      // With no open sync sockets, future HTTP requests already fetch fresh
      // Project policy on admission; keep the last settled snapshot intact
      // so `projectUnavailable` still distinguishes known members during an outage.
      if (!host.hasOpenSyncSockets()) return new Response(null, { status: 204 });
      await host.documentReady();
      await host.ensureRehydrated();
      try {
        const deadline = await host.renewProjectLease();
        if (deadline !== null) host.ensureProjectLease().leaseBound(deadline);
      } catch (error) {
        if (!isMap(error) || error.code !== "project_policy_unavailable") throw error;
      }
      await host.scheduleNextAlarm();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === BLOCK_STATS_ROUTE) {
      // The block stats backfill (block-stats.ts) asks from the cron. It
      // runs outside the admission queue and writes only its D1 row.
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!blockStatsEnabled(host.env)) throw new HttpError(404, "Not found");
      if (!host.metadata || pageState(host.metadata) !== "active")
        return json({ outcome: "unavailable", state: pageState(host.metadata) });
      await host.documentReady();
      await host.ensureRehydrated();
      if (!host.handle) return json({ outcome: "unavailable", state: "active" });
      await host.reportBlockStats();
      return json({ outcome: "written", state: "active" });
    }
    if (url.pathname === "/internal/search-sync") {
      // A pass can take seconds, so it runs outside the admission queue.
      if (!searchIndexEnabled(host.env)) throw new HttpError(404, "Not found");
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      const body = await searchSyncBody(request);
      // The answer's `state` tells a sweeping Catalog whether the Page is
      // gone for good. A missing or deleted Page opens no document, so
      // these answers come from the record alone, before documentReady.
      if (!host.metadata)
        return json({ outcome: "unavailable", recipient: false, state: "missing" });
      if (pageState(host.metadata) === "deleted") {
        // A deletion the lifecycle has not finished sends its own
        // removals (retireIndex). Otherwise every reader the record still
        // names gets its removal now; a reader that does not answer stays
        // in the record for the next ask.
        if (!host.pendingLifecycle && host.env.CATALOGS)
          try {
            await host.removeFromSearchIndexes();
          } catch (error) {
            logFailure(error, "search-remove");
          }
        return json({ outcome: "unavailable", recipient: false, state: "deleted" });
      }
      await host.documentReady();
      await host.ensureRehydrated();
      // A Catalog's backfill names itself (`recipient`): the pass pushes
      // to it whatever this host's record says it holds, and the answer
      // says whether it is a recipient, so a Catalog that is not stops
      // asking. A host with no writer (its documents are not open, or the
      // handle has no event API) still answers who the recipients are, so
      // a sweeping Catalog never tombstones a real reader's row.
      const recipient = () =>
        body.recipient !== undefined &&
        searchRecipients(host.metadata).some(({ principal }) => principal === body.recipient);
      if (!host.searchPush)
        return json({
          outcome: "unavailable",
          recipient: recipient(),
          state: pageState(host.metadata),
        });
      const outcome = await host.searchPush.sync({ refresh: body.recipient });
      return json({ outcome, recipient: recipient(), state: pageState(host.metadata) });
    }
    // A shared-Page check of a host that hasn't booted answers from its
    // record when it can (page-startup.ts).
    let listing: unknown;
    if (url.pathname === "/internal/catalog") {
      if (request.headers.get(LISTING_HEADER) === "candidate")
        listing = await request.json().catch(() => undefined);
      const answer = await host.catalogFromRecord(request, listing);
      if (answer) return answer;
    }
    await timingFor(request).measure("boot", async () => {
      await host.documentReady();
      await host.ensureRehydrated();
    });
    // This request is live: content effects deferred from the repository's
    // loop, or a coalesced time whose timer never fired, run now, and so
    // does a search push pass that is queued or due for its retry.
    host.contentActivity?.pump();
    host.searchPush?.pump();
    host.commentInbox?.pump();
    flushUsage(host.env, host.ctx);
    // Both an owner retry and Catalog reconciliation can be the next request
    // after a member Catalog refused delivery. Retry the current observation
    // without disturbing a newer transition or sending a settled title.
    if (
      (url.pathname === "/internal/restore" || url.pathname === "/internal/lifecycle-state") &&
      !host.pendingLifecycle &&
      pageState(host.metadata) === "active" &&
      host.titleProjection?.name === "pending"
    ) {
      if (host.metadata?.memberListing === 1 && host.hasTitleDrift()) await host.withdrawListing();
      await host.deliverTitleProjection();
    }
    // Host-only routes for the owner's Catalog. The gateway never forwards
    // /internal/* paths, so only the host namespace reaches them.
    if (url.pathname === "/internal/lifecycle-receipt") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
      const args = await pageArguments(request);
      if (
        typeof args.key !== "string" ||
        !args.key.startsWith("host/operation/") ||
        typeof args.fingerprint !== "string" ||
        !["trash_page", "restore_page", "purge_page"].includes(String(args.operation)) ||
        !host.metadata ||
        args.page_id !== host.metadata.pageId ||
        normalizeOrgId(args.org_id) !== normalizeOrgId(host.metadata.orgId) ||
        !normalizeOrgId(host.metadata.orgId)
      )
        throw new HttpError(400, "Invalid lifecycle receipt request");
      if (host.pendingLifecycle) await host.settleLifecycle();
      await host.ctx.storage.sync();
      const matched = await readLifecycleReceiptOrDeletion(host as unknown as PageLifecycleHost, {
        key: args.key,
        operation: String(args.operation),
        fingerprint: args.fingerprint,
      });
      if (!matched) {
        if (host.lifecycleState().name === "deleting")
          throw new HttpError(503, "Page deletion barriers are still pending");
        return json({ found: false, current: host.lifecycleCurrent() });
      }
      if (matched.entry.operation === "purge_page")
        await settleRecordedPurge(host as unknown as PageLifecycleHost, matched.entry);
      if (host.lifecycleState().name === "deleting")
        throw new HttpError(503, "Page deletion barriers are still pending");
      return json({ found: true, record: matched.entry, current: host.lifecycleCurrent() });
    }
    if (url.pathname === "/internal/lifecycle-state") {
      // Report only settled state: a pending transition completes first, or
      // the Catalog keeps counting the slot while this answers 503.
      if (host.pendingLifecycle) {
        try {
          await host.settleLifecycle();
        } catch (error) {
          logFailure(error, "lifecycle-state");
          const failed = pageLifecycle.step(host.lifecycleState(), { type: "commitFailed" });
          return host.lifecycleReply(failed.response);
        }
      }
      return json(host.metadata ? host.lifecycleCurrent() : { state: "missing" });
    }
    if (url.pathname === "/internal/tombstone") {
      // A pending trash or restore would otherwise rewrite its record over
      // the tombstone when it settles.
      if (host.pendingLifecycle) await host.settleLifecycle();
      return await host.acceptTombstone();
    }
    if (url.pathname === "/internal/content-target") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw spaceNotFound();
      const args = await pageArguments(request);
      if (
        !host.metadata ||
        host.metadata.pageId !== args.page_id ||
        host.metadata.owner !== args.owner ||
        pageState(host.metadata) !== "active" ||
        host.pendingLifecycle
      )
        throw spaceNotFound();
      await host.ctx.storage.sync();
      return json({ page_id: host.metadata.pageId });
    }
    const identity = prepared?.identity ?? (await host.identify(request, listing));
    admissionIdentity = identity;
    // An ambiguous storage failure retains the exact proposed ACL/receipt.
    // Normal HTTP work retries that barrier before reading or changing it.
    // The unqueued routes leave both barriers to queued work.
    const unqueued = ["/api/sync", "/api/saved", RENDER_SYNC_PATH].includes(url.pathname);
    if (host.pendingAccess && !unqueued) await host.installAccess(host.pendingAccess);
    // Likewise a lifecycle transition whose barrier failed completes first.
    if (host.pendingLifecycle && !unqueued) await host.settleLifecycle();
    if (url.pathname === "/internal/lifecycle-owner") {
      requireWrite(identity);
      const args = await pageArguments(request);
      if (args.action !== "trash" && args.action !== "restore" && args.action !== "purge")
        throw new HttpError(400, "Invalid lifecycle action");
      if (!host.metadata) return json({ owner: null });
      if (args.page_id !== host.metadata.pageId) throw new HttpError(400, "Invalid page_id");
      const expectedOperation = LIFECYCLE_OPERATIONS[args.action];
      const hasMatchingReceipt = async () => {
        if (!validNonce(args.nonce)) return false;
        const key = await operationKey(args, identity, "lifecycle");
        return Boolean(
          await readLifecycleReceiptOrDeletion(host as unknown as PageLifecycleHost, {
            key,
            operation: expectedOperation,
          }),
        );
      };
      const ownerAnswer = () =>
        json({
          owner: host.metadata!.owner,
          ...(host.metadata!.orgId ? { org_id: host.metadata!.orgId } : {}),
        });
      if (pageState(host.metadata) === "deleted") {
        if (await hasMatchingReceipt()) return ownerAnswer();
        throw new HttpError(404, "Page not found", "page_not_found");
      }
      const enforced = host.enforcedMetadata?.(identity) ?? {
        ...host.metadata,
        projectAccess: host.projectAccessForCaller(identity),
      };
      if (host.projectUnavailable?.(identity)) {
        if (host.metadata.owner === identity.principal && (await hasMatchingReceipt()))
          return ownerAnswer();
        throw projectPolicyUnavailable();
      }
      if (agentAllowsLifecycle(enforced, identity, args.action)) return ownerAnswer();
      if (host.metadata.owner === identity.principal && (await hasMatchingReceipt()))
        return ownerAnswer();
      const hidden = host.hiddenRefusal(identity, false);
      if (hidden) throw hidden;
      const active =
        pageState(enforced) === "trashed"
          ? { ...enforced, deleted: false, trash: undefined, purged: undefined }
          : enforced;
      if (
        !host.disclosesDeletion(identity.principal) &&
        !pageAccess(active, identity, { now: Date.now() }).canRead
      )
        throw new HttpError(404, "Page not found", "page_not_found");
      throw new HttpError(403, "Document access denied", "page_access_denied");
    }
    if (url.pathname === "/internal/register") return await host.register(request, identity);
    if (url.pathname === "/internal/create") {
      requireWrite(identity);
      const args = await pageArguments(request);
      // An org-hosted creation names the canonical `org_id`; only that org's
      // `OrgCatalog` can vouch for it (requireOrgCreation). A legacy Project
      // member's delegated creation names the Project owner.
      const hasOrgId = args.org_id !== undefined && args.org_id !== null;
      const orgId = hasOrgId ? normalizeOrgId(args.org_id) : null;
      if (hasOrgId && !orgId) throw new HttpError(400, "Invalid org_id");
      const owner = args.owner;
      if (owner !== undefined && (typeof owner !== "string" || !owner))
        throw new HttpError(400, "Invalid owner");
      const delegated = owner !== undefined && owner !== identity.principal;
      if (orgId && delegated)
        throw new HttpError(400, "Organization Pages cannot use delegated personal ownership");
      if (host.metadata) {
        const storedOrgId = normalizeOrgId(host.metadata.orgId);
        // Metadata can be installed before creation persistence succeeds.
        // Replaying the recorded import preserves its exact history.
        const creation = await host.ctx.storage.get<PageCreationIntent>("host/creation");
        if (orgId || storedOrgId) {
          if (!orgId || storedOrgId !== orgId) throw new HttpError(403, "Document access denied");
          if (creation) {
            if (host.metadata.owner !== identity.principal)
              throw new HttpError(403, "Document access denied");
            await host.requireOrgCreation(orgId, host.metadata.pageId, identity);
          } else {
            // Finished creation replay: always enforce live access policy first so
            // revocation or org departure is never bypassed after activation.
            try {
              loadedPageValue(host.policy, "access policy").account(identity);
            } catch (error) {
              const is403 =
                error instanceof PermissionDenied ||
                (error instanceof HttpError && error.status === 403);
              if (!is403) throw error;
              const now = Date.now();
              const hasLiveLease =
                Array.isArray(identity.organizations) &&
                identity.organizations.some(
                  (lease) =>
                    lease?.namespace === identity.namespace &&
                    normalizeOrgId(lease.id) === orgId &&
                    typeof lease.expiresAt === "number" &&
                    Number.isFinite(lease.expiresAt) &&
                    lease.expiresAt > now,
                );
              const sameCreator =
                host.metadata.owner === identity.principal &&
                (host.metadata.agentId ?? null) === (creationReference(identity).agentId ?? null);
              if (!sameCreator || !hasLiveLease) throw error;
              // Only succeeds while OrgCatalog's projects/pages row is still
              // `pending`. Once activated, `/internal/creation-check` returns
              // 404 -> 403, preserving post-activation revocation.
              await host.requireOrgCreation(orgId, host.metadata.pageId, identity);
            }
          }
        } else if (delegated) {
          if (host.metadata.owner !== args.owner)
            throw new HttpError(403, "Document access denied");
          await host.requireDelegatedCreation(args.owner, host.metadata.pageId, identity);
        } else loadedPageValue(host.policy, "access policy").account(identity);
        if (creation) await host.finishCreation(creation);
        else await host.flush();
        return json(
          await host.createdReply(
            host.metadata.createdReceipt ?? {
              page_id: host.metadata.pageId,
              title: pageDocument(loadedPageValue(host.handle, "document handle").doc()).title,
              heads: A.getHeads(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
              ),
            },
          ),
        );
      }
      if (!validPageId(args?.page_id) || (host.ctx.id.name && args.page_id !== host.ctx.id.name))
        throw new HttpError(400, "Invalid page_id");
      validateCreateInput(args);
      const orgPin = orgId ? await host.requireOrgCreation(orgId, args.page_id, identity) : null;
      if (delegated) await host.requireDelegatedCreation(args.owner, args.page_id, identity);
      let intent = await host.ctx.storage.get<PageCreationIntent>("host/creation");
      let created;
      if (intent) {
        // Catalog / OrgCatalog handles argument replay; this DO independently pins ownership.
        if (orgPin) {
          if (
            normalizeOrgId(intent.metadata.orgId) !== orgPin.orgId ||
            intent.metadata.owner !== orgPin.owner ||
            (intent.metadata.agentId ?? null) !== orgPin.agentId
          )
            throw new HttpError(403, "Document access denied");
        } else if (
          normalizeOrgId(intent.metadata.orgId) !== null ||
          intent.metadata.owner !== (delegated ? owner : identity.principal) ||
          (delegated && intent.metadata.creator?.principal !== identity.principal)
        )
          throw new HttpError(403, "Document access denied");
      } else {
        try {
          const doc = A.change(
            A.from(createPageData({ pageId: args.page_id, title: args.title })),
            (draft) => initializePage(draft, args.markdown ?? ""),
          );
          assertDocumentLimits(doc);
          const warnings = [
            titleLengthWarning(doc.title),
            openingTitleWarning(doc),
            listStartWarning(args.markdown),
            ...mermaidSyntaxWarnings(doc),
          ].filter(Boolean);
          const documentId = interpretAsDocumentId(generateAutomergeUrl());
          const creatorReference = creationReference(identity);
          const creatorAgentId = creatorReference.agentId;
          const metadata: PageHostRecord = orgPin
            ? {
                recordStorage: "automerge",
                // Org-hosted Pages never opt into personal Catalog `memberListing` delegation.
                pageId: args.page_id,
                owner: orgPin.owner,
                ...(orgPin.agentId && { agentId: orgPin.agentId }),
                orgId: orgPin.orgId,
                documentId,
                comments_doc: await commentsDocUuid(args.page_id),
                documentFormats: { ...MEMBER_FORMATS },
                deleted: false,
                createdReceipt: {
                  page_id: args.page_id,
                  title: doc.title,
                  heads: A.getHeads(doc),
                  ...firstBlockAddresses(doc),
                  ...(warnings.length ? { warnings } : {}),
                },
              }
            : {
                recordStorage: "automerge",
                ...(memberListingEnabled(host.env) && { memberListing: 1 }),
                pageId: args.page_id,
                owner: delegated ? owner : identity.principal,
                // Record who asked for the Page: principal when delegated (a
                // Project member adding a Page the Project owner owns), and the
                // creating agent id whenever an agent created it so linked-actor
                // authz lets agents edit their own Pages.
                ...((delegated || creatorAgentId) && {
                  creator: {
                    ...(delegated && { principal: identity.principal }),
                    ...(creatorAgentId && { agentId: creatorAgentId }),
                  },
                }),
                documentId,
                // The Page's comments document, by its deployment-relative id.
                comments_doc: await commentsDocUuid(args.page_id),
                // The format of each document type the Page holds. The comments
                // document is created at boot, in the format named here.
                documentFormats: { ...MEMBER_FORMATS },
                deleted: false,
                // Location lives in the owner's Catalog; the receipt there adds it.
                // The Page's initial nodes' ids, so the first edit needs no read.
                createdReceipt: {
                  page_id: args.page_id,
                  title: doc.title,
                  heads: A.getHeads(doc),
                  ...firstBlockAddresses(doc),
                  ...(warnings.length ? { warnings } : {}),
                },
              };
          // The receipt's revision is minted in the put that records the
          // intent, so every reply to this creation names the same one.
          const clock = await revisionClock(host.ctx.storage);
          created = revisionPlan(host.ctx.storage, clock.at, clock.horizon);
          metadata.createdReceipt.revision = await created.handle(PAGE_DOC, A.getHeads(doc));
          intent = { metadata, bytes: A.save(doc), creatorReference };
          assertIntentSize("host/creation", [intent.bytes], { metadata, creatorReference });
        } catch (error) {
          if (isMap(error) && error.code === "unsupported_markdown") {
            const response = errorResponse(error, "page-create");
            response.headers.set("x-pages-create-rejected", "before-intent");
            return response;
          }
          if (!isMap(error) || error.status !== 413) throw error;
          const response = json({ error: error.message }, 413);
          response.headers.set("x-pages-create-rejected", "before-intent");
          return response;
        }
        await host.ctx.storage.put({ "host/creation": intent, ...created.writes });
        await created.settle();
      }
      if (!intent) throw new Error("Missing creation intent");
      await host.initializeRepo(intent.metadata);
      await host.finishCreation(intent);
      // Creating a Page is no content change, and an agent often fills
      // the Page in over its next edits: its card is due at the window's
      // end, like an edit's.
      host.cardDueWanted = true;
      return json(await host.createdReply(intent.metadata.createdReceipt), 201);
    }
    const lifecycle = LIFECYCLE_ROUTES[url.pathname];
    const hidden = host.hiddenRefusal(identity, admissionRoute);
    if (hidden) {
      if (lifecycle && host.metadata && pageState(host.metadata) === "trashed") {
        const response = errorResponse(hidden, "page-lifecycle");
        response.headers.set("x-pages-lifecycle-rejected", "before-change");
        return response;
      }
      throw hidden;
    }
    if (pageState(host.metadata) === "trashed" && !host.handle && !host.formatRefusal()) {
      await host.loadDocument();
      if (!host.handle) throw new HttpError(503, "Page is temporarily unavailable");
    }
    if (lifecycle) {
      try {
        return await host.lifecycle(request, identity, lifecycle);
      } catch (error) {
        // Every 4xx is raised before the lifecycle record changes. The
        // Catalog can release its reservation, as for a rejected creation.
        if (
          !isMap(error) ||
          typeof error.status !== "number" ||
          !(error.status >= 400 && error.status < 500) ||
          error.status === 404
        )
          throw error;
        const response = errorResponse(error, "page-lifecycle");
        response.headers.set("x-pages-lifecycle-rejected", "before-change");
        return response;
      }
    }
    const deleted = host.deletedRefusal(identity, admissionRoute);
    if (deleted) throw deleted;
    if (url.pathname === CONTENT_IMPACT_PATH) {
      // The owner's Catalog previewing or confirming a Project's deletion:
      // what this content document holds, and the heads it holds them at.
      // Like Trash and purge it runs from the record, before the format
      // refusal: a record in a format this build doesn't write reports its
      // lifecycle revision only, with null heads and counts, and nothing
      // opens its documents.
      const enforced = host.enforcedMetadata?.(identity) ?? {
        ...loadedPageValue(host.metadata, "metadata"),
        projectAccess: host.projectAccessForCaller(identity),
      };
      if (!agentAllowsLifecycle(enforced, identity, "trash")) {
        if (host.projectUnavailable?.(identity)) throw projectPolicyUnavailable();
        throw new HttpError(403, "Document access denied");
      }
      if (pageState(host.metadata) !== "active")
        throw new HttpError(404, "Page not found", "page_not_found");
      const revision = loadedPageValue(host.metadata, "metadata").lifecycleRevision ?? 0;
      if (host.formatRefusal())
        return json({
          page_id: loadedPageValue(host.metadata, "metadata").pageId,
          revision,
          heads: null,
          comment_heads: null,
          ...discussionOf(null, undefined),
        });
      await host.loadComments();
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const comments = host.commentsView();
      return json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        revision,
        heads: A.getHeads(doc),
        comment_heads: comments ? A.getHeads(comments) : [],
        ...discussionOf(doc, comments),
      });
    }
    const state = pageState(host.metadata);
    // Pointer intent isn't an open. Only the owner can prepare a Page.
    // Never claim an invitation, observe a reader, or send sync metadata.
    if (url.pathname === "/internal/open-preview") {
      const metadata = loadedPageValue(host.metadata, "metadata");
      if (
        state !== "active" ||
        identity.principal !== metadata.owner ||
        host.recoveryBlocked ||
        host.formatRefusal()
      )
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      if (!loadedPageValue(host.policy, "access policy").account(identity).canRead)
        throw new HttpError(403, "Document access denied");
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const preview = pagePreview(doc);
      const view = firstPreviewView(preview.blocks[0]?.content ?? []);
      return json({
        page_id: metadata.pageId,
        identity: { principal: identity.principal },
        preview,
        view_snapshots: view
          ? await currentSnapshots(host, [view]).catch(() => undefined)
          : undefined,
      });
    }
    // Breadcrumb enrichment is a passive read. Do not claim invitations,
    // record an open or load source text on behalf of a Page reader.
    if (url.pathname === "/internal/project-modules") {
      const { owner, page_id } = await pageArguments(request);
      if (state !== "active" || host.metadata?.owner !== owner || host.metadata?.pageId !== page_id)
        throw spaceNotFound();
      loadedPageValue(host.policy, "access policy").account(identity);
      const unopened = host.formatRefusal();
      if (unopened) throw unopened;
      const modules = listSources(host.sourcesView()).filter(
        (s) => s.media_type === "text/javascript",
      );
      const limit = 6;
      return json({
        modules: modules.slice(0, limit).map(({ source_id, name, source_revision }) => ({
          source_id,
          name,
          source_revision,
        })),
        more: modules.length > limit,
      });
    }
    // A render route writes nothing but its consumed id. An index report still
    // owed waits for the next request of another kind.
    if (
      !["/api/sync", "/api/saved", "/internal/subject-profiles"].includes(url.pathname) &&
      !RENDER_HOST_PATHS.includes(url.pathname)
    ) {
      await host.repairIndex();
    }
    loadedPageValue(host.policy, "access policy").account(identity);
    // A record in a format this build doesn't write opens no document. The
    // shared-Page check and sharing answer from the record; the socket
    // closes with this refusal (connect); every other route is refused.
    const unopened = host.formatRefusal();
    if (unopened && !RECORD_ROUTES.includes(url.pathname)) throw unopened;
    if (!unqueued && host.metadata?.memberListing === 1 && host.hasTitleDrift())
      await host.withdrawListing();
    if (url.pathname === "/internal/subject-profiles") {
      if (request.method !== "POST" || identity.credentialKind !== "oidc")
        throw new HttpError(403, "A signed-in browser session is required");
      if (!loadedPageValue(host.policy, "access policy").account(identity).canRead)
        throw new HttpError(403, "Document access denied");
      return json(await admitSubjectProfiles(host, request, identity));
    }
    if (url.pathname === DOWNLOAD_AUTHORIZE_PATH) {
      if (pageState(host.metadata) !== "active")
        throw new HttpError(410, "Page is in Trash", "page_trashed");
      const args = await pageArguments(request);
      if (
        args.page_id !== host.metadata?.pageId ||
        args.asset_id !== request.headers.get("x-pages-download-asset")
      )
        throw new HttpError(400, "Invalid download reference");
      loadedPageValue(host.policy, "access policy").account(identity, false);
      return json({ page_id: args.page_id });
    }
    if (RENDER_HOST_PATHS.includes(url.pathname)) return await host.render(request, identity);
    if (url.pathname === ASSET_AUTHORIZE_PATH) {
      const args = await pageArguments(request);
      if (
        args.page_id !== loadedPageValue(host.metadata, "metadata").pageId ||
        typeof args.write !== "boolean"
      )
        throw new HttpError(400, "Invalid image access request");
      const capability = identity.credentialKind === UPLOAD_CREDENTIAL;
      // An upload capability authorizes uploads, never reads.
      if (capability && !args.write) throw uploadRefusal("misused");
      // Uploads need edit access. Asset storage has no per-Page aggregate
      // quota, so comment access alone doesn't open it: commenters comment
      // in text, and can't attach images until that quota exists.
      loadedPageValue(host.policy, "access policy").account(identity, args.write);
      if (args.completion) {
        if (!args.write) throw new HttpError(400, "An upload completion requires write access");
        if (!isMap(args.completion)) throw uploadRefusal("misused");
        const { asset_id } = args.completion;
        const source = capability
          ? "upload" in identity && isMap(identity.upload)
            ? uploadSource(identity.upload.source)
            : undefined
          : uploadSource(args.completion.source);
        if (!source || typeof asset_id !== "string" || !/^[0-9a-f]{64}$/.test(asset_id))
          throw uploadRefusal("misused");
        const uploadId =
          capability && "uploadId" in identity ? identity.uploadId : args.completion.file_id;
        const nonce = await fingerprint("named_upload", { uploadId, source, asset_id }, identity);
        const receipt = await host.writeSources(request, identity, {
          operation: ASSET_UPLOAD_OPERATION,
          arguments: {
            nonce,
            operations: [{ op: "set_source", ...source, asset_id, source_revision: null }],
          },
        });
        const result = receipt?.result;
        const edit: unknown =
          isMap(result) && Array.isArray(result.edits) ? result.edits[0] : undefined;
        if (!isMap(edit)) throw Error("Missing source edit receipt");
        const { source_id, source_revision } = edit;
        return json({ source_id, source_revision });
      }
      // A capability's binding goes back to the gateway, which checks the
      // bytes against it before storing them.
      return json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        ...(capability && "upload" in identity && { upload: identity.upload }),
      });
    }
    if (url.pathname === "/internal/view-snapshot" && request.method === "POST") {
      const args = prepared?.args ?? (await pageArguments(request));
      requireWrite(identity);
      loadedPageValue(host.policy, "access policy").account(identity, true);
      if (state !== "active" || host.recoveryBlocked || args.principal !== identity.principal)
        throw new HttpError(403, "Cannot save figure preview");
      return await saveViewSnapshot(host, request, args, prepared?.snapshotImage);
    }
    if (url.pathname === "/internal/view-state" && request.method === "POST") {
      const args = prepared?.args ?? (await pageArguments(request));
      return json(
        await host.mutateViewState(
          identity,
          args as import("../model/view-state-doc.ts").StatePatchRequest,
        ),
      );
    }
    if (url.pathname === "/internal/card-image/authorize") {
      // A writer's grid card image (card-images.ts): this host's policy
      // and its loaded document decide, never D1.
      try {
        const accepted = await authorizeCardImageUpload({
          args: await pageArguments(request),
          pageId: loadedPageValue(host.metadata, "metadata").pageId,
          owner: loadedPageValue(host.metadata, "metadata").owner,
          identity,
          account: () => loadedPageValue(host.policy, "access policy").account(identity, true),
          currentHash: async () =>
            host.handle ? (await pageCard(pageDocument(host.handle.doc()))).card_hash : null,
          guard: (host.cardImageGuard ??= new CardImageGuard()),
        });
        // Admitted uploads are numbered in order, durably, so the bucket can
        // refuse an older first screen that lands late (card-images.ts).
        const revision = ((await host.ctx.storage.get<number>(CARD_IMAGE_REVISION_KEY)) ?? 0) + 1;
        await host.ctx.storage.put(CARD_IMAGE_REVISION_KEY, revision);
        // The JSON card the grid compares against catches up from this
        // live request, so a Page untouched since cards shipped gets both.
        host.pageCard?.request();
        host.pageCard?.pump();
        return json({ ...accepted, revision });
      } catch (error) {
        return cardImageRefusal(error, "card-image");
      }
    }
    if (url.pathname === "/internal/catalog") {
      // A loaded host's first check reports this Page's current row and
      // fixes the time its title was observed.
      host.cacheTitle();
      const fence = request.headers.get(LISTING_FENCE);
      const offered = fence && (await host.offerListing());
      const observation =
        host.titleProjection && "record" in host.titleProjection
          ? host.titleProjection.record
          : undefined;
      const response = json(
        catalogAnswer(
          {
            ...loadedPageValue(host.metadata, "metadata"),
            projectAccess: host.projectAccessForCaller(identity),
          },
          identity,
          {
            listing: host.parentListing(request, identity),
            title: host.pageTitle(),
            observed: {
              at: observation?.observed_at,
              keep: observation?.keep !== false,
            },
            contentUpdatedAt: host.catalogContentTime(),
            formats: formatsReported(host.env),
            rolePartial: host.inheritedPartial(identity),
          },
        ),
      );
      if (offered && fence) response.headers.set(LISTING_FENCE, fence);
      return response;
    }
    if (url.pathname === "/internal/access") {
      const args = prepared?.args ?? (await pageArguments(request));
      if (args.read) requireAccessInspection(identity);
      else requireAccessActionScope(identity, args.action);
      const metadata = loadedPageValue(host.metadata, "metadata");
      const creatorPrincipal = metadata.creator?.principal ?? metadata.owner;
      const hasOrgAdminLease =
        !("actor" in identity && identity.actor?.id) &&
        Boolean(identity.organizations?.some((lease) => lease.role === "admin"));
      const mayResolveInherited =
        identity.principal === metadata.owner ||
        identity.principal === creatorPrincipal ||
        hasOrgAdminLease;
      const inherited = mayResolveInherited
        ? await resolveInheritedAccess(host.env as ProjectAccessEnv, metadata).catch(() => null)
        : null;
      const effective = {
        ...metadata,
        projectAccess: mayResolveInherited
          ? (inherited?.project ?? host.projectAccessForCaller(identity))
          : host.projectAccessForCaller(identity),
      };
      if (!pageAccess(effective, identity).canManageAccess && identity.credentialKind === "oauth")
        throw new HttpError(403, "Only the Page owner can manage sharing");
      if (args.read) {
        const projection = await sharingProjection(effective, identity, host.env);
        return json(projection);
      }
      if (state === "trashed")
        throw new HttpError(409, "Restore this Page before changing access", "page_trashed");
      const result = await proposeSharingMutation(effective, identity, args, Date.now(), host.env);
      // Replays repeat persistence: an earlier barrier may have failed after
      // installing the in-memory ACL and receipt.
      await host.installAccess({ ...metadata, acl: result.metadata.acl });
      // Only the receipt: nothing after the commit can fail the change. The
      // caller reads the access list again when it needs it.
      return json({ revision: result.receipt.revision });
    }
    if (url.pathname === "/api/connect" && request.method === "GET") {
      if (state === "active") await host.observeMemberName(identity);
      host.cacheTitle(identity);
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const viewIds = host.viewDocumentIds();
      const [pictures, profile] = await Promise.all([
        state === "active" &&
        !host.recoveryBlocked &&
        loadedPageValue(host.policy, "access policy").account(identity).canRead
          ? timingFor(request)
              .measure("snapshots", () => currentSnapshots(host, Object.keys(viewIds)))
              .catch(() => undefined)
          : undefined,
        tryReadUserProfile(host.env, identity.principal),
      ]);
      const commentsId = host.commentsHandle
        ? commentsDocumentId(loadedPageValue(host.commentsUuid, "comments UUID"))
        : undefined;
      const answer = json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        documentId: loadedPageValue(host.metadata, "metadata").documentId,
        // The comments document syncs on the same socket.
        ...(host.commentsHandle && { commentsDocumentId: commentsId }),
        // The sources document and each view, once they exist, sync on
        // the same socket to a client that declares their formats.
        documents: pageDocuments(
          loadedPageValue(
            recordDocumentFormats(loadedPageValue(host.metadata, "metadata")),
            "document formats",
          ),
          loadedPageValue(host.metadata, "metadata").documentId,
          commentsId,
          host.sourcesView()
            ? derivedDocumentId(loadedPageValue(host.sourcesUuid, "sources UUID"))
            : undefined,
          viewIds,
          host.stateDoc()
            ? derivedDocumentId(loadedPageValue(host.stateUuid, "state UUID"))
            : undefined,
        ),
        view_snapshots: pictures,
        recordStorage: "automerge",
        serverSenderId: host.serverSenderId,
        identity: publicIdentity(withLiveDisplayName(identity, profile)),
        canWrite:
          !host.recoveryBlocked &&
          loadedPageValue(host.policy, "access policy").account(identity).canWrite,
        access: {
          ...loadedPageValue(host.policy, "access policy").account(identity),
          ...(host.recoveryBlocked && { canWrite: false, canComment: false }),
        },
        ...(host.recoveryBlocked && { recovery: host.recoveryBlocked }),
        ...(incompleteHistory(doc) && { historyIncomplete: incompleteHistory(doc) }),
        ...(state === "trashed" && { trash: publicTrash(trashedMetadata(host.metadata)) }),
        peerProfiles: host.profiles(),
        ...host.actorSnapshot(),
        activity: host.activityState().snapshot(),
        // The head script asks for this on a Page route, so the viewer can
        // show the Page read-only before its runtimes load and it syncs.
        // Admission above already refused anyone who can't read the Page;
        // a Page in Trash gets none, so its notice isn't hidden.
        ...(url.searchParams.get("preview") === "1" &&
          state !== "trashed" &&
          loadedPageValue(host.policy, "access policy").account(identity).canRead && {
            // Bind the preview to the same snapshot, outside its byte budget.
            preview: pagePreview(doc),
            previewHeads: A.getHeads(doc),
          }),
      });
      return withOpenTiming(answer, timingFor(request));
    }
    if (url.pathname === "/api/sync" && request.method === "GET") {
      if (host.metadata?.memberListing === 1)
        await timingFor(request).measure("listing", () => host.prepareListingSocket());
      return withOpenTiming(host.connect(request, identity), timingFor(request));
    }
    if (url.pathname === "/api/saved" && request.method === "POST") {
      const { heads, comment_heads, schema_features } = await pageArguments(request);
      await host.waitForHeads(heads, schema_features);
      // A viewer that wrote comments waits for those heads too.
      if (comment_heads !== undefined && host.commentsHandle)
        await host.waitForHeads(comment_heads, schema_features, host.commentsHandle);
      loadedPageValue(host.policy, "access policy").account(await host.identify(request));
      const durableHeads = A.getHeads(
        pageDocument(loadedPageValue(host.handle, "document handle").doc()),
      );
      const durableCommentHeads = host.commentsHandle && A.getHeads(host.commentsHandle.doc());
      await host.flush();
      if (host.metadata?.memberListing === 1 && host.hasTitleDrift())
        await host.withdrawListingOnQueue();
      host.cacheTitle();
      return json({ durableHeads, ...(durableCommentHeads && { durableCommentHeads }) });
    }
    if (url.pathname === "/internal/tool") {
      const body = await pageToolCall(request);
      if (body.operation === "read_asset") {
        const args = body.arguments ?? {};
        const { representation } = assetReadArguments(args);
        if (representation === "download" && pageState(host.metadata) !== "active")
          throw new HttpError(410, "Page is in Trash", "page_trashed");
        loadedPageValue(host.policy, "access policy").account(identity, false);
        const source =
          args.source_id !== undefined ? readSource(host.sourcesView(), args.source_id) : undefined;
        let resolvedSourceRevision = source?.source_revision;
        let assetId = source?.asset_id ?? (args.asset_id as string);
        if (source && args.source_revision !== undefined) {
          const pinned = source.history.find((state) => state.revision === args.source_revision);
          if (!pinned)
            throw new HttpError(
              400,
              "The source history does not hold that revision",
              "unknown_source_revision",
            );
          resolvedSourceRevision = pinned.revision;
          assetId = pinned.asset_id;
        }
        return json({
          page_id: host.metadata?.pageId,
          asset_id: assetId,
          ...(source && {
            source_id: source.source_id,
            source_revision: resolvedSourceRevision,
          }),
          ...(representation === "download" &&
            (await issueAssetDownload(
              host.ctx.storage,
              loadedPageValue(host.metadata, "metadata").pageId,
              assetId,
              identity,
              pagesPublicOrigin({
                NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                  host.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
                  "public origin",
                ),
              }),
            ))),
        });
      }
      if (body.operation === "read_page_presence") {
        const args = body.arguments;
        if (
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          args.page_id !== loadedPageValue(host.metadata, "metadata").pageId ||
          Object.keys(args).some((key) => key !== "page_id")
        )
          throw new HttpError(400, "Invalid presence arguments");
        // Who is on the Page, resolved against it now. It names no revision
        // and writes nothing; read_page names the revision an edit uses.
        const presence = host
          .activityState()
          .read(pageDocument(loadedPageValue(host.handle, "document handle").doc()));
        const projected = await attachToolAuthorProfiles(presence, "read_page_presence", host.env);
        const bytes = new TextEncoder().encode(JSON.stringify(projected)).byteLength;
        return json(bytes <= ACTIVITY_LIMITS.readBytes ? projected : presence);
      }
      if (
        body.operation === "read_page" &&
        isMap(body.arguments) &&
        Object.hasOwn(body.arguments, "render")
      )
        return json(await host.renderLink(identity, body.arguments));
      if (["read_page", "read_page_changes", "list_page_comments"].includes(body.operation)) {
        host.cacheTitle(identity);
        const options: import("./tool-reads.ts").ReadToolOptions &
          import("./tool-changes.ts").ReadChangesOptions = {
          contentProjection: host.readProjection,
          activeNodes:
            body.operation === "list_page_comments"
              ? undefined
              : host.activeNodes?.read(
                  pageDocument(loadedPageValue(host.handle, "document handle").doc()),
                ),
          recovery: host.recoveryBlocked,
          historyIncomplete: incompleteHistory(
            pageDocument(loadedPageValue(host.handle, "document handle").doc()),
          ),
          libraries: standardImports,
          getPresence: (doc) => host.activityState().read(doc, { excludeAgent: identity }),
          commentsDoc: host.commentsView(),
          sourcesDoc: host.sourcesView(),
          stateDoc: host.stateDoc(),
          datasetSummary: (assetId) => host.datasetSummary(assetId),
          sourceText: (assetId, maxBytes) => host.sourceText(assetId, maxBytes),
          profileEnv: host.env,
          views: host.viewReads(),
          revisions: host.revisionTable(),
          writers: (changes) =>
            resolveWriters(
              {
                storage: host.ctx.storage,
                prefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
                claim: (actor) => loadedPageValue(host.plain, "sync host").claim(actor),
              },
              changes,
            ),
        };
        if (
          body.operation === "read_page" &&
          isMap(body.arguments) &&
          typeof body.arguments.view_id === "string" &&
          state === "active" &&
          !host.recoveryBlocked
        ) {
          const id = body.arguments.view_id;
          const pictures = await currentSnapshots(host, [id]).catch(() => undefined);
          options.viewSnapshot = pictures?.[id]?.light ?? pictures?.[id]?.dark;
        }
        const result =
          body.operation === "read_page_changes"
            ? await readChangesTool(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
                body.arguments ?? {},
                options,
              )
            : await readTool(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
                body.operation,
                body.arguments ?? {},
                options,
              );
        if (
          body.operation === "read_page" &&
          result.status === 200 &&
          state !== "trashed" &&
          "heads" in result &&
          Array.isArray(result.heads)
        ) {
          await host.observeMemberName(identity);
          // Browser edits can land while the revision is named. Capture the
          // targets on the revision the agent read; cursors carry them forward.
          const heads = result.heads;
          host.publishAgentPresence(
            identity,
            "read",
            (doc: A.Doc<import("../types/pages.d.ts").PageDoc>) =>
              readTargets(A.view(doc, heads), body.arguments ?? {}, result.body),
            heads,
          );
        }
        if (state === "trashed" && result.body && typeof result.body === "object")
          result.body.trash = publicTrash(trashedMetadata(host.metadata));
        // The gateway asks the owner's Catalog where this Page is and shows
        // the caller what they may see of it.
        if (body.operation === "read_page" && result.status === 200 && result.body) {
          const meta = loadedPageValue(host.metadata, "metadata");
          result.body._owner = meta.owner;
          if (meta.orgId) result.body._org_id = meta.orgId;
        }
        return json(result.body, result.status);
      }
      if (["manage_page_comment", "reply_page_comment"].includes(body.operation))
        return json(await host.writeComment(request, identity, body));
      if (body.operation === "report_comment_activity") {
        loadedPageValue(host.policy, "access policy").account(identity, "comment");
        const commentsDoc = host.commentsView();
        const profile = await tryReadUserProfile(host.env, identity.principal);
        const presenceIdentity = withLiveDisplayName(identity, profile);
        return json(
          host
            .activityState()
            .reportCommentActivity(
              commentsDoc ? commentsDocument(commentsDoc) : null,
              presenceIdentity,
              body.arguments,
            ),
        );
      }
      loadedPageValue(host.policy, "access policy").account(identity, true);
      if (body.operation === "put_page_tag" || body.operation === "delete_page_tag") {
        if (state === "trashed")
          throw new HttpError(409, "Restore this Page before changing its tags", "page_trashed");
        // Access and Trash state are decided here, in the queue. The write
        // is D1 work, so it runs after the queue releases this request
        // (writeTag).
        const tag = host.tagArgument(body.arguments);
        const pageId = loadedPageValue(host.metadata, "metadata").pageId;
        return new AfterQueue(async () => {
          try {
            return json(
              await host.writeTag(body.operation === "put_page_tag", identity, pageId, tag),
            );
          } catch (error) {
            if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
              logFailure(error, "page");
            return errorResponse(await host.agentRefusal(error), "page");
          }
        });
      }
      if (body.operation === "report_page_progress") {
        const revision = body.arguments?.revision;
        // The targets' revision resolves before the snapshot it is checked in.
        const heads =
          revision === undefined ? undefined : await headsFor(host.ctx.storage, PAGE_DOC, revision);
        const profile = await tryReadUserProfile(host.env, identity.principal);
        const presenceIdentity = withLiveDisplayName(identity, profile);
        return json(
          host
            .activityState()
            .report(
              pageDocument(loadedPageValue(host.handle, "document handle").doc()),
              presenceIdentity,
              body.arguments,
              heads,
            ),
        );
      }
      // An upload URL needs what an upload needs: write scope (checked by
      // the gateway) and current edit access (just above). It lasts no
      // longer than the access of the identity the upload will stand for.
      if (body.operation === ASSET_UPLOAD_OPERATION)
        return json(
          await issueAssetUpload(host.ctx.storage, {
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
            identity,
            args: body.arguments,
            origin: pagesPublicOrigin({
              NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                host.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
                "public origin",
              ),
            }),
            accessUntil: (claims) =>
              uploaderEditUntil(
                loadedPageValue(host.policy, "access policy").metadata(undefined),
                claims,
                host.env,
              ),
          }),
        );
      if (body.operation !== "edit_page") throw new HttpError(400, "Unknown document operation");
      const editArgs = body.arguments ?? {};
      const ops = Array.isArray(body.arguments?.operations) ? body.arguments.operations : [];
      // One journal entry writes one document. A set_view writes one view's
      // document: its batch holds it alone, whatever else the batch holds,
      // so its rule is the one a mixed batch hears.
      if (ops.some((op) => op?.op === "set_view")) {
        if (ops.length !== 1)
          throw new HttpError(
            400,
            "A batch with set_view holds only that one operation. Send the other operations in a second edit_page request.",
            "invalid_arguments",
          );
        return json(await host.writeView(request, identity, body));
      }
      if (ops.some((op) => op?.op === "set_view_state")) {
        if (ops.length !== 1)
          throw new HttpError(
            400,
            "A batch with set_view_state holds only that one operation. Send the other operations in a second edit_page request.",
            "invalid_arguments",
          );
        return json(await host.writeViewState(request, identity, body));
      }
      // A batch with a set_source writes the sources document and nothing
      // else.
      const sourceOps = ops.filter((op) => ["set_source", "delete_source"].includes(op?.op)).length;
      if (sourceOps && sourceOps !== ops.length)
        throw new HttpError(
          400,
          "A batch with set_source or delete_source holds only source operations. Send the other operations in a second edit_page request.",
          "invalid_arguments",
        );
      if (sourceOps) return json(await host.writeSources(request, identity, body));
      // Ops that create a node naming a stored asset (model/node-registry.ts).
      const inserts = ops.filter(
        (op) => insertOperation(op?.op) || op?.op === "set_image" || op?.op === "set_node",
      );
      // Where this batch landed, captured inside the change so the cursors
      // name the characters it wrote. A replayed receipt has no caret.
      const presence: {
        caret?: ReturnType<typeof writeTargets>;
        heads?: string[];
        changeHashes?: string[];
        commentHeads?: string[];
      } = {};
      const bindingKey = (binding: { source_id: string; revision?: string }) =>
        `${binding.source_id}\0${binding.revision ?? ""}`;
      const bindingMediaTypes = new Map<string, string>();

      // A move re-anchors the comment threads on the text it moves. Both the
      // Page change and the comments rewrite are journaled in one entry under
      // edit_page's nonce, so a restart between the two handle updates finishes
      // re-anchoring on boot without waiting for a caller retry. Both changes
      // name the caller as their writer. A peer that moves its own thread's
      // anchor between this read and the rewrite is overwritten.
      const moves = ops.some((op) => op?.op === "move_nodes")
        ? moveComments({ threads: commentThreads(host.commentsView()) })
        : null;
      await host.withdrawListing();
      const pageReceipt = await documentMutation({
        storage: host.ctx.storage,
        hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
        handle: loadedPageValue(host.handle, "document handle"),
        operation: body.operation,
        args: editArgs,
        identity,
        prepare: inserts.length
          ? async () => {
              if (inserts.length > 100)
                throw Object.assign(
                  new HttpError(400, "Provide up to 100 operations", "invalid_edit_selector"),
                  { editReason: "batch_invalid" },
                );
              let assets;
              try {
                assets = insertedAssets(inserts, loadedPageValue(host.metadata, "metadata").pageId);
              } catch (error) {
                if (!isMap(error)) throw error;
                const at = refusingOperation(ops, (one) =>
                  insertedAssets(one, loadedPageValue(host.metadata, "metadata").pageId),
                );
                throw atOperation(
                  withRefusal(
                    new HttpError(
                      400,
                      typeof error.message === "string" ? error.message : String(error),
                      "invalid_edit_selector",
                    ),
                    error,
                  ),
                  at,
                  ops[at],
                );
              }
              // Each names an asset stored on this Page, of its kind. One
              // the gateway holds an asset_from for, and this Page lacks,
              // asks the gateway to copy it (dataset-copies.ts).
              await checkHintedAssets(assets, body.asset_hints, ({ asset, assetId, mediaType }) => {
                if (asset !== "image" && asset !== "dataset")
                  throw new Error("Unknown inserted asset kind");
                return ASSET_CHECKS[asset](host.env.PAGES_ASSETS, {
                  pageId: loadedPageValue(host.metadata, "metadata").pageId,
                  assetId,
                  ...(mediaType && { mediaType }),
                });
              });
              // A new table binding must resolve now. Existing consumers remain
              // readable after deletion or history eviction.
              for (const op of inserts) {
                const binding = op.attrs?.binding;
                if (!binding) continue;
                const source = readSource(host.sourcesView(), binding.source_id);
                const target = boundVersion(source, binding);
                if (!target)
                  throw new HttpError(
                    400,
                    "The source history does not hold that revision",
                    "unknown_source_revision",
                  );
                if (!DATAFRAME_MEDIA_TYPES.includes(target.media_type))
                  throw new HttpError(
                    415,
                    `A dataframe can only bind Parquet or CSV sources; source "${binding.source_id}" is ${target.media_type}. Use a view to display it.`,
                  );
                if (op.attrs.media_type !== undefined && op.attrs.media_type !== target.media_type)
                  throw new HttpError(
                    415,
                    `Source "${binding.source_id}" is ${target.media_type}, not ${op.attrs.media_type}`,
                  );
                bindingMediaTypes.set(bindingKey(binding), target.media_type);
              }
              // Each view node names a view this Page holds. The refusal
              // names the ones a view node can name, at most MAX_VIEWS.
              for (const viewId of insertedViews(inserts))
                if (host.viewDoc(viewId)?.revision === undefined) {
                  const held = (await host.storedViewIds()).filter(
                    (id) => host.viewDoc(id)?.revision !== undefined,
                  );
                  throw Object.assign(
                    new HttpError(
                      400,
                      `No view "${viewId}" on this Page, which holds ${held.length ? held.join(", ") : "none"}. Create it with set_view, then insert its node.`,
                      "unknown_view",
                    ),
                    { details: { view_ids: held } },
                  );
                }
              // The Page queue orders ACL changes; OAuth/key expiry and revocation
              // can still happen while immutable object metadata is being read.
              loadedPageValue(host.policy, "access policy").account(
                await host.identify(request),
                true,
              );
            }
          : undefined,
        apply: (doc, effectiveArgs) => {
          try {
            const trace: import("../model/agent-presence.ts").EditTraceEntry[] = [];
            const resolvedArgs =
              bindingMediaTypes.size > 0 && Array.isArray(effectiveArgs.operations)
                ? {
                    ...effectiveArgs,
                    operations: effectiveArgs.operations.map((op) => {
                      if (
                        !isMap(op) ||
                        !(
                          (op.op === "insert_node" && op.type === "dataframe") ||
                          op.op === "set_node"
                        ) ||
                        !isMap(op.attrs) ||
                        !isMap(op.attrs.binding) ||
                        op.attrs.media_type !== undefined
                      )
                        return op;
                      const media_type = bindingMediaTypes.get(
                        bindingKey(op.attrs.binding as { source_id: string; revision?: string }),
                      );
                      return media_type ? { ...op, attrs: { ...op.attrs, media_type } } : op;
                    }),
                  }
                : effectiveArgs;
            const options = {
              operation: body.operation,
              arguments: resolvedArgs,
              identity: publicIdentity(identity),
              trace,
              comments: moves,
              sourceMediaType: (binding: import("../types/pages.d.ts").PagesSourceBinding) => {
                try {
                  return boundVersion(readSource(host.sourcesView(), binding.source_id), binding)
                    ?.media_type;
                } catch {
                  // A deleted source has no type to correct the node to.
                  return undefined;
                }
              },
            };
            const result = applyPageOperation(pageDocument(doc), options);
            if (body.operation === "edit_page") {
              try {
                presence.caret = writeTargets(pageDocument(doc), trace);
              } catch (error) {
                logFailure(error, "agent-presence");
              }
            }
            return result;
          } catch (error) {
            // The batch cannot apply as written: zero or multiple matches, or
            // an unknown block, operation or mark (400). An edit to a node
            // this build can't read is refused with 409 (newer_content), as
            // a target-scoped edit does.
            if (!isMap(error)) throw error;
            const status = error.code === "newer_content" ? 409 : 400;
            throw withRefusal(
              Object.assign(
                new HttpError(
                  status,
                  typeof error.message === "string" ? error.message : String(error),
                  typeof error.code === "string" ? error.code : "invalid_edit_selector",
                ),
                isMap(error.details) && { details: error.details },
              ),
              error,
            );
          }
        },
        ...(moves && {
          companion: {
            doc: COMMENTS_DOC,
            handle: loadedPageValue(host.commentsHandle, "comments handle"),
            prepare: () =>
              moves.rewrites.size
                ? (draft) =>
                    applyCommentRewrites({ threads: commentThreads(draft) }, moves.rewrites)
                : null,
            receipt: async (_result, plan, heads) => {
              if (!moves.rewrites.size && !moves.detached.length) return undefined;
              return {
                ...(heads && { comment_revision: await plan.handle(COMMENTS_DOC, heads) }),
                comments: {
                  reanchored: [...moves.rewrites.keys()],
                  detached: [...new Set(moves.detached)],
                },
              };
            },
            onHeads: (heads) => (presence.commentHeads = heads),
          },
        }),
        flush: () => host.flush(),
        onHeads: (heads) => (presence.heads = heads),
        onChangeHashes: (hashes) => (presence.changeHashes = hashes),
      });
      host.cacheTitle();
      if (presence.changeHashes?.length)
        loadedPageValue(host.handle, "document handle").broadcast({
          kind: "tool-edit",
          identity: {
            ...publicIdentity(identity),
            ...("session" in identity && identity.session && { session: identity.session }),
          },
          heads: presence.changeHashes,
          change_hashes: true,
        });
      const caret = presence.caret;
      if (caret) {
        host.publishAgentPresence(
          identity,
          "write",
          () =>
            caret.map((target) =>
              target.kind === "block" ? target : { ...target, heads: presence.heads },
            ),
          undefined,
        );
      }
      // An exact retry can cross an upgrade. Resume the old comments lane with
      // its original nonce and fingerprint, or replay its completed receipt.
      // New moves store both changes together and never enter this branch.
      let receipt = pageReceipt;
      const editResult = pageReceipt?.result;
      if (isMap(editResult) && editResult.reanchor) {
        const { reanchor, ...result } = editResult;
        if (!isReanchorPlan(reanchor)) throw Error("Invalid comment rewrite in edit receipt");
        const rewrites = new Map(reanchor.rewrites);
        let reanchored;
        if (rewrites.size) {
          reanchored = await documentMutation({
            storage: host.ctx.storage,
            hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
            handle: loadedPageValue(host.commentsHandle, "comments handle"),
            doc: COMMENTS_DOC,
            lane: "reanchor",
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
            operation: "reanchor_comments",
            args: { nonce: editArgs.nonce, threads: [...rewrites.keys()] },
            identity,
            baseRevision: () => undefined,
            guard: (input) => input,
            apply: (draft) => applyCommentRewrites({ threads: commentThreads(draft) }, rewrites),
            flush: () => host.flush(),
            onHeads: (heads) => (presence.commentHeads = heads),
          });
        }
        receipt = {
          ...pageReceipt,
          result,
          ...(reanchored?.comment_revision
            ? { comment_revision: reanchored.comment_revision }
            : {}),
          comments: { reanchored: [...rewrites.keys()], detached: reanchor.detached },
        };
      }
      if (presence.commentHeads) {
        loadedPageValue(host.commentsHandle, "comments handle").broadcast({
          kind: "tool-edit",
          identity: publicIdentity(identity),
          heads: presence.commentHeads,
          comments: true,
        });
      }
      return json(receipt);
    }
    throw new HttpError(404, "Not found");
  } catch (error) {
    // Before anything was journaled: the gateway copies, then sends the
    // batch again.
    if (error instanceof DatasetCopyRequired) return copyRequiredResponse(error);
    if (error instanceof SourceCopyRequired) return sourceCopyRequiredResponse(error);
    if (!admissionRoute) return errorResponse(await host.agentRefusal(error), "page");
    if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
      logFailure(error, "page");
    return admissionErrorResponse(error, { stage: "page", identity: admissionIdentity });
  } finally {
    // Still live: a change this request made (a tool edit, a save that
    // waited for a peer's heads) was observed by now, and its flush runs
    // on this request's hold.
    host.contentActivity?.pump();
    await host.armCardDue().catch((error) => logFailure(error, "page-card"));
    host.searchPush?.pump();
    host.commentInbox?.pump();
    flushUsage(host.env, host.ctx);
  }
}
