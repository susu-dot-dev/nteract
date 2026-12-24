import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { AuthsuConfigError, authsuPrincipal, authsuPrincipalNamespace } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  readAuthsuSyncProfile,
  verifyAuthsuSyncMessage,
  type AuthsuSyncProfile,
  type AuthsuSyncSubject,
} from "./authsu-sync-source.ts";
import { compareAndSetProfile, readProfileSyncSnapshot } from "./principal-profiles-store.ts";
import type {
  ProfileSyncKey,
  ProfileSyncSnapshot,
  ProfileSyncWrite,
  ProfileValues,
} from "./principal-profiles-store.ts";
import type { WaitUntilContext } from "./request-hold.ts";

type PagesEnv = import("../types/pages.d.ts").PagesEnv;
type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;

export type AuthsuQueueMessage = {
  body: unknown;
  ack(): void;
  retry(): void;
};

export type AuthsuQueueBatch = {
  messages: readonly AuthsuQueueMessage[];
};

const MAX_CAS_ATTEMPTS = 3;

export class ProfileSyncConflictError extends Error {
  constructor() {
    super("Authsu profile refresh conflicted repeatedly");
    this.name = "ProfileSyncConflictError";
  }
}

type SyncFailureReason =
  | "config_invalid"
  | "upstream_unavailable"
  | "protocol_error"
  | "revision_conflict"
  | "sync_failed";

function syncFailureReason(error: unknown): SyncFailureReason {
  if (error instanceof AuthsuConfigError) return "config_invalid";
  if (error instanceof AuthsuUnavailable) return "upstream_unavailable";
  if (error instanceof AuthsuProtocolError) return "protocol_error";
  if (error instanceof ProfileSyncConflictError) return "revision_conflict";
  return "sync_failed";
}

function logSyncFailure(error: unknown): void {
  // Upstream errors can contain credentials or profile data; log only the fixed reason code.
  console.error("[pages-native]", {
    service: "nteract-pages-native",
    event: "authsu.profile_sync_failed",
    reason: syncFailureReason(error),
    timestamp: new Date().toISOString(),
  });
}

function profileSyncKey(namespace: string, subject: AuthsuSyncSubject): ProfileSyncKey {
  switch (subject.kind) {
    case "user":
      return { kind: "user", principal: authsuPrincipal(namespace, subject.id) };
    case "agent":
      return { kind: "agent", agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, subject.id) };
    case "org":
      return { kind: "org", provider: IDENTITY_PROVIDER.AUTHSU, organizationId: subject.id };
  }
}

function profileSyncWrite(
  key: ProfileSyncKey,
  namespace: string,
  profile: AuthsuSyncProfile | null,
): ProfileSyncWrite {
  if (profile !== null && profile.kind !== key.kind) throw new AuthsuProtocolError();
  const fields = {
    displayName: profile?.displayName ?? null,
    pictureUrl: profile?.pictureUrl ?? null,
    removed: profile === null || profile.removed,
  };
  if (key.kind === "agent") {
    const ownerPrincipal =
      profile && profile.kind === "agent" ? authsuPrincipal(namespace, profile.ownerId) : null;
    return { ...key, ...fields, ownerPrincipal };
  }
  return { ...key, ...fields };
}

/** Whether applying `next` over `previous` changes any rendered display field. */
export function profileDisplayChanged(
  previous: ProfileSyncSnapshot | null,
  next: ProfileValues,
): boolean {
  if (!previous) return true;
  // A tombstone preserves prior display fields when the provider omits them.
  const displayName =
    next.removed && next.displayName === null ? previous.profile.displayName : next.displayName;
  const pictureUrl =
    next.removed && next.pictureUrl === null ? previous.profile.pictureUrl : next.pictureUrl;
  return (
    previous.profile.displayName !== displayName ||
    previous.profile.pictureUrl !== pictureUrl ||
    previous.profile.removed !== next.removed
  );
}

async function refreshSubject(
  env: PagesEnv,
  subject: AuthsuSyncSubject,
  ctx?: WaitUntilContext | null,
): Promise<ProfileSyncKey | null> {
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new AuthsuConfigError("Authsu profile sync requires D1");
  const namespace = authsuPrincipalNamespace(env);
  const key = profileSyncKey(namespace, subject);

  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const previous = await readProfileSyncSnapshot(db, key, ctx);
    const profile = await readAuthsuSyncProfile(env, subject);
    const entry = profileSyncWrite(key, namespace, profile);
    if (await compareAndSetProfile(db, entry, previous?.revision ?? null, ctx)) {
      return profileDisplayChanged(previous, entry) ? key : null;
    }
  }
  throw new ProfileSyncConflictError();
}

/**
 * Acknowledge only committed refreshes; mark failures for retry.
 * Duplicate notifications for the same subject in one batch share a single
 * authoritative read and CAS write because every message in the batch was
 * enqueued before that read begins.
 */
export async function handleAuthsuSyncQueue(
  batch: AuthsuQueueBatch,
  env: PagesEnv,
  refresh?: (env: PagesEnv, body: unknown) => Promise<void>,
  ctx?: WaitUntilContext | null,
): Promise<void> {
  if (refresh) {
    for (const message of batch.messages) {
      try {
        await refresh(env, message.body);
        message.ack();
      } catch (error) {
        logSyncFailure(error);
        message.retry();
      }
    }
    return;
  }

  const grouped = new Map<string, { subject: AuthsuSyncSubject; messages: AuthsuQueueMessage[] }>();
  for (const message of batch.messages) {
    let subject: AuthsuSyncSubject;
    try {
      subject = await verifyAuthsuSyncMessage(env, message.body);
    } catch (error) {
      logSyncFailure(error);
      message.retry();
      continue;
    }
    const id = `${subject.kind}:${subject.id}`;
    const existing = grouped.get(id);
    if (existing) {
      existing.messages.push(message);
    } else {
      grouped.set(id, { subject, messages: [message] });
    }
  }

  for (const { subject, messages } of grouped.values()) {
    try {
      await refreshSubject(env, subject, ctx);
      for (const message of messages) message.ack();
    } catch (error) {
      logSyncFailure(error);
      for (const message of messages) message.retry();
    }
  }
}
