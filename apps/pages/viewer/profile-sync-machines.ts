// Pure state machines for the Automerge profile sync engine:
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

export type ProfileShardState =
  | Readonly<{ status: "stopped" }>
  | Readonly<{ status: "connecting"; attempt: number; senderId: string }>
  | Readonly<{ status: "connected"; senderId: string }>
  | Readonly<{ status: "reconnecting"; attempt: number; delayMs: number }>;

export type ProfileShardEvent =
  | Readonly<{ type: "start"; senderId: string }>
  | Readonly<{ type: "open" }>
  | Readonly<{ type: "close"; fatal?: boolean }>
  | Readonly<{ type: "online"; senderId: string }>
  | Readonly<{ type: "retry"; senderId: string }>
  | Readonly<{ type: "stop" }>;

export const PROFILE_SHARD_STOPPED: ProfileShardState = Object.freeze({ status: "stopped" });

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
    case "connecting": {
      if (event.type === "open") {
        return Object.freeze({
          status: "connected",
          senderId: state.senderId,
        });
      }
      if (event.type === "close") {
        if (event.fatal) return PROFILE_SHARD_STOPPED;
        const attempt = state.attempt + 1;
        return Object.freeze({
          status: "reconnecting",
          attempt,
          delayMs: profileShardBackoffMs(attempt),
        });
      }
      return state;
    }
    case "connected": {
      if (event.type === "close") {
        if (event.fatal) return PROFILE_SHARD_STOPPED;
        const attempt = 1;
        return Object.freeze({
          status: "reconnecting",
          attempt,
          delayMs: profileShardBackoffMs(attempt),
        });
      }
      return state;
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
  | Readonly<{ status: "admitting"; dirty: boolean }>
  | Readonly<{ status: "granted"; exp: number }>
  | Readonly<{ status: "renewing"; exp: number; dirty: boolean }>
  | Readonly<{ status: "revoked" }>;

export type ProfileGrantEvent =
  | Readonly<{ type: "targets_changed" }>
  | Readonly<{ type: "admitted"; exp: number | null }>
  | Readonly<{ type: "renew_due" }>
  | Readonly<{ type: "failed" }>
  | Readonly<{ type: "revoked" }>
  | Readonly<{ type: "reset" }>;

export const PROFILE_GRANT_IDLE: ProfileGrantState = Object.freeze({ status: "idle" });
export const PROFILE_GRANT_REVOKED: ProfileGrantState = Object.freeze({ status: "revoked" });

const PROFILE_GRANT_ADMITTING_CLEAN: ProfileGrantState = Object.freeze({
  status: "admitting",
  dirty: false,
});
const PROFILE_GRANT_ADMITTING_DIRTY: ProfileGrantState = Object.freeze({
  status: "admitting",
  dirty: true,
});

function settleAdmitted(dirty: boolean, exp: number | null): ProfileGrantState {
  if (dirty) return PROFILE_GRANT_ADMITTING_CLEAN;
  if (exp !== null) return Object.freeze({ status: "granted", exp });
  return PROFILE_GRANT_IDLE;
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
      if (event.type === "targets_changed") return PROFILE_GRANT_ADMITTING_CLEAN;
      return state;
    }
    case "admitting": {
      switch (event.type) {
        case "targets_changed":
          return state.dirty ? state : PROFILE_GRANT_ADMITTING_DIRTY;
        case "admitted":
          return settleAdmitted(state.dirty, event.exp);
        case "failed":
          return PROFILE_GRANT_IDLE;
        case "revoked":
          return PROFILE_GRANT_REVOKED;
        default:
          return state;
      }
    }
    case "granted": {
      switch (event.type) {
        case "targets_changed":
          return PROFILE_GRANT_ADMITTING_CLEAN;
        case "renew_due":
          return Object.freeze({
            status: "renewing",
            exp: state.exp,
            dirty: false,
          });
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
              });
        case "admitted":
          return settleAdmitted(state.dirty, event.exp);
        case "failed":
          return Object.freeze({ status: "granted", exp: state.exp });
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
