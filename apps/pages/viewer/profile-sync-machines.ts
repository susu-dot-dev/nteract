// Pure state machines for the versioned-SQLite profile sync engine:
// 1. Per-shard WebSocket connection lifecycle (`profileShardStep`).
// 2. Per-Page capability grant lifecycle (`profileGrantStep`).

export const PROFILE_SHARD_BACKOFF_MS: readonly number[] = Object.freeze([
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
]);

export function profileShardBackoffMs(attempt: number): number {
  if (Number.isNaN(attempt) || attempt <= 1) return PROFILE_SHARD_BACKOFF_MS[0];
  if (!Number.isFinite(attempt)) {
    return PROFILE_SHARD_BACKOFF_MS[PROFILE_SHARD_BACKOFF_MS.length - 1];
  }
  const index = Math.min(Math.floor(attempt) - 1, PROFILE_SHARD_BACKOFF_MS.length - 1);
  return PROFILE_SHARD_BACKOFF_MS[index];
}

export type ProfileShardFatalReason = "auth" | "protocol";

export type ProfileShardState =
  | Readonly<{ status: "stopped" }>
  | Readonly<{ status: "fatal"; reason: ProfileShardFatalReason }>
  | Readonly<{ status: "connecting"; attempt: number; senderId: string }>
  | Readonly<{ status: "connected"; senderId: string; attempt: number }>
  // The host said to sign in: the session is being checked before a reconnect.
  | Readonly<{ status: "authenticating"; attempt: number }>
  | Readonly<{ status: "reconnecting"; attempt: number; delayMs: number }>;

export type ProfileShardEvent =
  | Readonly<{ type: "start"; senderId: string }>
  | Readonly<{ type: "open" }>
  | Readonly<{ type: "synced" }>
  | Readonly<{
      type: "close";
      fatal?: boolean;
      fatalReason?: ProfileShardFatalReason;
      signInRequired?: boolean;
    }>
  | Readonly<{ type: "session_checked"; signedOut: boolean }>
  | Readonly<{ type: "online"; senderId: string }>
  | Readonly<{ type: "retry"; senderId: string }>
  | Readonly<{ type: "stop" }>;

export const PROFILE_SHARD_STOPPED: ProfileShardState = Object.freeze({ status: "stopped" });
export const PROFILE_SHARD_FATAL: ProfileShardState = Object.freeze({
  status: "fatal",
  reason: "auth",
});
export const PROFILE_SHARD_PROTOCOL_FATAL: ProfileShardState = Object.freeze({
  status: "fatal",
  reason: "protocol",
});

function fatalShardState(reason?: ProfileShardFatalReason): ProfileShardState {
  return reason === "protocol" ? PROFILE_SHARD_PROTOCOL_FATAL : PROFILE_SHARD_FATAL;
}

function closedShardState(
  attempts: number,
  event: Extract<ProfileShardEvent, { type: "close" }>,
): ProfileShardState {
  if (event.fatal) return fatalShardState(event.fatalReason);
  const attempt = attempts + 1;
  return event.signInRequired
    ? Object.freeze({ status: "authenticating", attempt })
    : reconnectingShardState(attempt);
}

function reconnectingShardState(attempt: number): ProfileShardState {
  return Object.freeze({
    status: "reconnecting",
    attempt,
    delayMs: profileShardBackoffMs(attempt),
  });
}

export function profileShardStep(
  state: ProfileShardState,
  event: ProfileShardEvent,
): ProfileShardState {
  if (event.type === "stop") {
    return state.status === "stopped" ? state : PROFILE_SHARD_STOPPED;
  }

  switch (state.status) {
    case "stopped": {
      if (event.type === "start") {
        return Object.freeze({
          status: "connecting",
          attempt: 0,
          senderId: event.senderId,
        });
      }
      return state;
    }
    case "fatal": {
      return state;
    }
    case "connecting": {
      if (event.type === "open") {
        return Object.freeze({
          status: "connected",
          senderId: state.senderId,
          attempt: state.attempt,
        });
      }
      if (event.type === "close") return closedShardState(state.attempt, event);
      return state;
    }
    case "connected": {
      if (event.type === "synced") {
        return state.attempt === 0
          ? state
          : Object.freeze({
              status: "connected",
              senderId: state.senderId,
              attempt: 0,
            });
      }
      if (event.type === "close") return closedShardState(state.attempt, event);
      return state;
    }
    case "authenticating": {
      if (event.type !== "session_checked") return state;
      return event.signedOut ? PROFILE_SHARD_FATAL : reconnectingShardState(state.attempt);
    }
    case "reconnecting": {
      if (event.type === "retry") {
        return Object.freeze({
          status: "connecting",
          attempt: state.attempt,
          senderId: event.senderId,
        });
      }
      if (event.type === "online") {
        return Object.freeze({
          status: "connecting",
          attempt: 0,
          senderId: event.senderId,
        });
      }
      return state;
    }
  }
}

export const PROFILE_GRANT_RENEW_LEAD_MS = 2 * 60 * 1000;
export const PROFILE_GRANT_MIN_RENEW_DELAY_MS = 5_000;

export function profileGrantRenewDelayMs(exp: number, now: number): number {
  if (!Number.isFinite(exp) || !Number.isFinite(now)) {
    return PROFILE_GRANT_MIN_RENEW_DELAY_MS;
  }
  return Math.max(PROFILE_GRANT_MIN_RENEW_DELAY_MS, exp - PROFILE_GRANT_RENEW_LEAD_MS - now);
}

export type ProfileGrantState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "admitting"; dirty: boolean; attempt: number; exp: number | null }>
  // `attempt` counts tries since the last target change or renewal, so a host
  // that keeps rejecting fresh grants is asked less and less often.
  | Readonly<{ status: "granted"; exp: number; attempt: number }>
  | Readonly<{ status: "renewing"; exp: number; dirty: boolean; attempt: number }>
  | Readonly<{
      status: "retrying";
      attempt: number;
      delayMs: number;
      exp: number | null;
      renewAll: boolean;
    }>
  | Readonly<{ status: "revoked" }>;

export type ProfileGrantEvent =
  | Readonly<{ type: "targets_changed" }>
  | Readonly<{ type: "admitted"; exp: number | null }>
  | Readonly<{ type: "renew_due" }>
  | Readonly<{ type: "retry" }>
  | Readonly<{ type: "online" }>
  | Readonly<{ type: "failed" }>
  // The Profiles host refused a grant the gateway had issued.
  | Readonly<{ type: "rejected" }>
  | Readonly<{ type: "revoked" }>
  | Readonly<{ type: "reset" }>;

export const PROFILE_GRANT_IDLE: ProfileGrantState = Object.freeze({ status: "idle" });
export const PROFILE_GRANT_REVOKED: ProfileGrantState = Object.freeze({ status: "revoked" });

function admittingState(dirty: boolean, attempt: number, exp: number | null): ProfileGrantState {
  return Object.freeze({ status: "admitting", dirty, attempt, exp });
}

function settleAdmitted(dirty: boolean, exp: number | null, attempt: number): ProfileGrantState {
  if (dirty) return admittingState(false, 0, exp);
  if (exp !== null) return Object.freeze({ status: "granted", exp, attempt });
  return PROFILE_GRANT_IDLE;
}

function retryingState(
  previousAttempt: number,
  exp: number | null,
  renewAll: boolean,
): ProfileGrantState {
  const attempt = previousAttempt + 1;
  return Object.freeze({
    status: "retrying",
    attempt,
    delayMs: profileShardBackoffMs(attempt),
    exp,
    renewAll,
  });
}

export function profileGrantStep(
  state: ProfileGrantState,
  event: ProfileGrantEvent,
): ProfileGrantState {
  if (event.type === "reset") {
    return state.status === "idle" ? state : PROFILE_GRANT_IDLE;
  }

  switch (state.status) {
    case "idle": {
      if (event.type === "targets_changed") return admittingState(false, 0, null);
      if (event.type === "rejected") return retryingState(0, null, false);
      if (event.type === "revoked") return PROFILE_GRANT_REVOKED;
      return state;
    }
    case "admitting": {
      switch (event.type) {
        case "targets_changed":
          return state.dirty ? state : admittingState(true, state.attempt, state.exp);
        case "admitted":
          return settleAdmitted(state.dirty, event.exp, state.attempt);
        case "failed":
        case "rejected":
          return retryingState(state.attempt, state.exp, false);
        case "revoked":
          return PROFILE_GRANT_REVOKED;
        default:
          return state;
      }
    }
    case "granted": {
      switch (event.type) {
        case "targets_changed":
          return admittingState(false, 0, state.exp);
        case "renew_due":
          return Object.freeze({
            status: "renewing",
            exp: state.exp,
            dirty: false,
            attempt: 0,
          });
        case "rejected":
          return retryingState(state.attempt, state.exp, false);
        case "revoked":
          return PROFILE_GRANT_REVOKED;
        default:
          return state;
      }
    }
    case "renewing": {
      switch (event.type) {
        case "targets_changed":
          return state.dirty
            ? state
            : Object.freeze({
                status: "renewing",
                exp: state.exp,
                dirty: true,
                attempt: state.attempt,
              });
        case "admitted":
          return settleAdmitted(state.dirty, event.exp, state.attempt);
        case "failed":
        case "rejected":
          return retryingState(state.attempt, state.exp, true);
        case "revoked":
          return PROFILE_GRANT_REVOKED;
        default:
          return state;
      }
    }
    case "retrying": {
      switch (event.type) {
        case "retry":
          return state.renewAll && state.exp !== null
            ? Object.freeze({
                status: "renewing",
                exp: state.exp,
                dirty: false,
                attempt: state.attempt,
              })
            : admittingState(false, state.attempt, state.exp);
        case "online":
          return state.renewAll && state.exp !== null
            ? Object.freeze({
                status: "renewing",
                exp: state.exp,
                dirty: false,
                attempt: 0,
              })
            : admittingState(false, 0, state.exp);
        case "targets_changed":
          return admittingState(false, 0, state.exp);
        case "renew_due":
          return state.renewAll
            ? state
            : Object.freeze({
                ...state,
                renewAll: true,
              });
        case "revoked":
          return PROFILE_GRANT_REVOKED;
        default:
          return state;
      }
    }
    case "revoked": {
      return state;
    }
  }
}
