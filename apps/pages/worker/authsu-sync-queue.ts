import { AuthsuConfigError } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import { verifyAuthsuSyncMessage, type AuthsuSyncSubject } from "./authsu-sync-source.ts";
import { refreshAuthsuSubject } from "./profiles-client.ts";

type PagesEnv = import("../types/pages.d.ts").PagesEnv;

export type AuthsuQueueMessage = {
  body: unknown;
  /** Deliveries so far, this one included. */
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export type AuthsuQueueBatch = {
  messages: readonly AuthsuQueueMessage[];
};

const RETRY_BASE_SECONDS = 30;
const RETRY_MAX_SECONDS = 60 * 60;

/**
 * Seconds to wait before redelivery: 30 seconds, doubling to an hour. With the
 * consumer's `max_retries` this spans an authsu outage of about 18 hours before
 * a message reaches the dead-letter queue.
 */
export function authsuRetryDelaySeconds(attempts: number): number {
  return Math.min(RETRY_BASE_SECONDS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_SECONDS);
}

function retryLater(message: AuthsuQueueMessage): void {
  message.retry({ delaySeconds: authsuRetryDelaySeconds(message.attempts) });
}

type SyncFailureReason =
  | "config_invalid"
  | "upstream_unavailable"
  | "protocol_error"
  | "sync_failed";

const CODE_REASONS: Readonly<Record<string, SyncFailureReason>> = {
  server_misconfigured: "config_invalid",
  upstream_unavailable: "upstream_unavailable",
  upstream_protocol_error: "protocol_error",
};

function syncFailureReason(error: unknown): SyncFailureReason {
  if (error instanceof AuthsuConfigError) return "config_invalid";
  if (error instanceof AuthsuUnavailable) return "upstream_unavailable";
  if (error instanceof AuthsuProtocolError) return "protocol_error";
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && Object.hasOwn(CODE_REASONS, code)) {
      return CODE_REASONS[code]!;
    }
  }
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

/**
 * Acknowledge committed refreshes and obsolete v1 messages; retry failures with backoff.
 * Duplicate notifications for the same subject in one batch share a single
 * authoritative refresh on the `Profiles` Durable Object because every message
 * in the batch was enqueued before that refresh begins.
 */
export async function handleAuthsuSyncQueue(
  batch: AuthsuQueueBatch,
  env: PagesEnv,
  refresh?: (env: PagesEnv, body: unknown) => Promise<void>,
): Promise<void> {
  if (refresh) {
    for (const message of batch.messages) {
      try {
        await refresh(env, message.body);
        message.ack();
      } catch (error) {
        logSyncFailure(error);
        retryLater(message);
      }
    }
    return;
  }

  const grouped = new Map<string, { subject: AuthsuSyncSubject; messages: AuthsuQueueMessage[] }>();
  for (const message of batch.messages) {
    let subject: AuthsuSyncSubject | null;
    try {
      subject = await verifyAuthsuSyncMessage(env, message.body);
    } catch (error) {
      logSyncFailure(error);
      retryLater(message);
      continue;
    }
    if (subject === null) {
      message.ack();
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
      await refreshAuthsuSubject(env, subject);
      for (const message of messages) message.ack();
    } catch (error) {
      logSyncFailure(error);
      for (const message of messages) retryLater(message);
    }
  }
}
