import { AuthsuConfigError } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import { verifyAuthsuSyncMessage, type AuthsuSyncSubject } from "./authsu-sync-source.ts";
import { BodyTooLargeError, isLoopbackHost, readBoundedText } from "./http-safety.ts";
import { refreshAuthsuSubject } from "./profiles-client.ts";

export const LOCAL_AUTHSU_SYNC_PATH = "/dev/authsu-sync";
const MAX_LOCAL_SYNC_BODY_BYTES = 1024 * 1024;
const MAX_LOCAL_SYNC_BATCH = 100;

type LocalSyncResult = { action: "ack" } | { action: "retry"; delaySeconds?: number };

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Loopback-only local development receiver for `authsu`'s `scripts/sync-relay`
 * Worker (`POST /dev/authsu-sync`). Never mounts unless
 * `NOTEBOOK_CLOUD_LOCAL_OIDC === "true"` and the request targets a loopback host,
 * matching `/dev/oidc` and `/dev/authsu-backfill`.
 */
export async function handleLocalAuthsuSync(
  request: Request,
  env: PagesEnv,
  refresh?: (env: PagesEnv, body: unknown) => Promise<void>,
): Promise<Response | null> {
  const url = URL.parse(request.url);
  if (!url || url.pathname !== LOCAL_AUTHSU_SYNC_PATH) return null;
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
  let raw: string;
  try {
    raw = await readBoundedText(request.body, MAX_LOCAL_SYNC_BODY_BYTES, { fatal: true });
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return Response.json({ error: "payload_too_large" }, { status: 413, headers });
    }
    return Response.json({ error: "invalid_body" }, { status: 400, headers });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400, headers });
  }
  if (
    !isPlainRecord(parsed) ||
    !Array.isArray(parsed.messages) ||
    parsed.messages.length > MAX_LOCAL_SYNC_BATCH
  ) {
    return Response.json({ error: "invalid_messages" }, { status: 400, headers });
  }
  const results: Array<LocalSyncResult | null> = Array.from(
    { length: parsed.messages.length },
    () => null,
  );
  const messages: AuthsuQueueMessage[] = [];
  for (let i = 0; i < parsed.messages.length; i++) {
    const item = parsed.messages[i];
    if (!isPlainRecord(item) || !Object.hasOwn(item, "body")) {
      return Response.json({ error: "invalid_messages" }, { status: 400, headers });
    }
    const attempts =
      typeof item.attempts === "number" && Number.isFinite(item.attempts) && item.attempts >= 1
        ? item.attempts
        : item.attempts === undefined
          ? 1
          : null;
    if (attempts === null) {
      return Response.json({ error: "invalid_messages" }, { status: 400, headers });
    }
    const index = i;
    messages.push({
      body: item.body,
      attempts,
      ack() {
        if (results[index] === null) results[index] = { action: "ack" };
      },
      retry(options) {
        if (results[index] !== null) return;
        const delaySeconds = options?.delaySeconds;
        results[index] =
          typeof delaySeconds === "number" && Number.isFinite(delaySeconds) && delaySeconds > 0
            ? { action: "retry", delaySeconds }
            : { action: "retry" };
      },
    });
  }
  if (messages.length > 0) {
    await handleAuthsuSyncQueue({ messages }, env, refresh);
  }
  return Response.json(
    { results: results.map((entry) => entry ?? { action: "ack" }) },
    { status: 200, headers },
  );
}
