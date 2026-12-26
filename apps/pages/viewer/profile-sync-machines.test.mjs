import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROFILE_GRANT_IDLE,
  PROFILE_GRANT_MIN_RENEW_DELAY_MS,
  PROFILE_GRANT_RENEW_LEAD_MS,
  PROFILE_GRANT_REVOKED,
  PROFILE_SHARD_BACKOFF_MS,
  PROFILE_SHARD_FATAL,
  PROFILE_SHARD_PROTOCOL_FATAL,
  PROFILE_SHARD_STOPPED,
  profileGrantRenewDelayMs,
  profileGrantStep,
  profileShardBackoffMs,
  profileShardStep,
} from "./profile-sync-machines.ts";

test("profileShardBackoffMs follows the frozen backoff schedule and clamps edge cases", () => {
  assert.equal(Object.isFrozen(PROFILE_SHARD_BACKOFF_MS), true);
  assert.deepEqual(PROFILE_SHARD_BACKOFF_MS, [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]);

  assert.equal(profileShardBackoffMs(1), 1_000);
  assert.equal(profileShardBackoffMs(2), 2_000);
  assert.equal(profileShardBackoffMs(3), 4_000);
  assert.equal(profileShardBackoffMs(4), 8_000);
  assert.equal(profileShardBackoffMs(5), 15_000);
  assert.equal(profileShardBackoffMs(6), 30_000);
  assert.equal(profileShardBackoffMs(7), 30_000);
  assert.equal(profileShardBackoffMs(100), 30_000);

  // Edge cases: non-positive, fractional, non-finite, NaN
  assert.equal(profileShardBackoffMs(0), 1_000);
  assert.equal(profileShardBackoffMs(-5), 1_000);
  assert.equal(profileShardBackoffMs(-Infinity), 1_000);
  assert.equal(profileShardBackoffMs(Number.NaN), 1_000);
  assert.equal(profileShardBackoffMs(2.9), 2_000);
  assert.equal(profileShardBackoffMs(Infinity), 30_000);
});

test("profileShardStep covers every state × event transition", () => {
  const stopped = PROFILE_SHARD_STOPPED;
  const fatal = PROFILE_SHARD_FATAL;
  const protocolFatal = PROFILE_SHARD_PROTOCOL_FATAL;
  const connecting = Object.freeze({ status: "connecting", attempt: 2, senderId: "s-conn" });
  const connected = Object.freeze({ status: "connected", senderId: "s-live", attempt: 2 });
  const authenticating = Object.freeze({ status: "authenticating", attempt: 3 });
  const reconnecting = Object.freeze({ status: "reconnecting", attempt: 3, delayMs: 4_000 });

  const states = [
    ["stopped", stopped],
    ["fatal(auth)", fatal],
    ["fatal(protocol)", protocolFatal],
    ["connecting", connecting],
    ["connected", connected],
    ["authenticating", authenticating],
    ["reconnecting", reconnecting],
  ];

  const events = [
    ["start", { type: "start", senderId: "s-start" }],
    ["open", { type: "open" }],
    ["synced", { type: "synced" }],
    ["close", { type: "close" }],
    ["close(fatal:false)", { type: "close", fatal: false }],
    ["close(fatal:true)", { type: "close", fatal: true }],
    ["close(fatal:protocol)", { type: "close", fatal: true, fatalReason: "protocol" }],
    ["close(signIn)", { type: "close", signInRequired: true }],
    ["checked(same)", { type: "session_checked", signedOut: false }],
    ["checked(out)", { type: "session_checked", signedOut: true }],
    ["online", { type: "online", senderId: "s-online" }],
    ["retry", { type: "retry", senderId: "s-retry" }],
    ["stop", { type: "stop" }],
  ];

  const expected = {
    stopped: {
      start: { status: "connecting", attempt: 0, senderId: "s-start" },
      open: stopped,
      synced: stopped,
      close: stopped,
      "close(fatal:false)": stopped,
      "close(fatal:true)": stopped,
      "close(fatal:protocol)": stopped,
      "close(signIn)": stopped,
      "checked(same)": stopped,
      "checked(out)": stopped,
      online: stopped,
      retry: stopped,
      stop: stopped,
    },
    "fatal(auth)": {
      start: fatal,
      open: fatal,
      synced: fatal,
      close: fatal,
      "close(fatal:false)": fatal,
      "close(fatal:true)": fatal,
      "close(fatal:protocol)": fatal,
      "close(signIn)": fatal,
      "checked(same)": fatal,
      "checked(out)": fatal,
      online: fatal,
      retry: fatal,
      stop: { status: "stopped" },
    },
    "fatal(protocol)": {
      start: protocolFatal,
      open: protocolFatal,
      synced: protocolFatal,
      close: protocolFatal,
      "close(fatal:false)": protocolFatal,
      "close(fatal:true)": protocolFatal,
      "close(fatal:protocol)": protocolFatal,
      "close(signIn)": protocolFatal,
      "checked(same)": protocolFatal,
      "checked(out)": protocolFatal,
      online: protocolFatal,
      retry: protocolFatal,
      stop: { status: "stopped" },
    },
    connecting: {
      start: connecting,
      open: { status: "connected", senderId: "s-conn", attempt: 2 },
      synced: connecting,
      close: { status: "reconnecting", attempt: 3, delayMs: 4_000 },
      "close(fatal:false)": { status: "reconnecting", attempt: 3, delayMs: 4_000 },
      "close(fatal:true)": { status: "fatal", reason: "auth" },
      "close(fatal:protocol)": { status: "fatal", reason: "protocol" },
      "close(signIn)": authenticating,
      "checked(same)": connecting,
      "checked(out)": connecting,
      online: connecting,
      retry: connecting,
      stop: { status: "stopped" },
    },
    connected: {
      start: connected,
      open: connected,
      synced: { status: "connected", senderId: "s-live", attempt: 0 },
      close: { status: "reconnecting", attempt: 3, delayMs: 4_000 },
      "close(fatal:false)": { status: "reconnecting", attempt: 3, delayMs: 4_000 },
      "close(fatal:true)": { status: "fatal", reason: "auth" },
      "close(fatal:protocol)": { status: "fatal", reason: "protocol" },
      "close(signIn)": authenticating,
      "checked(same)": connected,
      "checked(out)": connected,
      online: connected,
      retry: connected,
      stop: { status: "stopped" },
    },
    authenticating: {
      start: authenticating,
      open: authenticating,
      synced: authenticating,
      close: authenticating,
      "close(fatal:false)": authenticating,
      "close(fatal:true)": authenticating,
      "close(fatal:protocol)": authenticating,
      "close(signIn)": authenticating,
      online: authenticating,
      retry: authenticating,
      "checked(same)": reconnecting,
      "checked(out)": fatal,
      stop: { status: "stopped" },
    },
    reconnecting: {
      start: reconnecting,
      open: reconnecting,
      synced: reconnecting,
      close: reconnecting,
      "close(fatal:false)": reconnecting,
      "close(fatal:true)": reconnecting,
      "close(fatal:protocol)": reconnecting,
      "close(signIn)": reconnecting,
      "checked(same)": reconnecting,
      "checked(out)": reconnecting,
      online: { status: "connecting", attempt: 0, senderId: "s-online" },
      retry: { status: "connecting", attempt: 3, senderId: "s-retry" },
      stop: { status: "stopped" },
    },
  };

  for (const [stateName, state] of states) {
    for (const [eventName, event] of events) {
      const next = profileShardStep(state, event);
      assert.deepEqual(next, expected[stateName][eventName], `${stateName} × ${eventName}`);
    }
  }
});

test("profileShardStep escalates backoff across retries and resets on synced or online", () => {
  let state = profileShardStep(PROFILE_SHARD_STOPPED, { type: "start", senderId: "s0" });
  assert.deepEqual(state, { status: "connecting", attempt: 0, senderId: "s0" });

  const expectedDelays = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    // Even if open succeeds, closing before `synced` (e.g. subscribe_failed) escalates backoff.
    if (i % 2 === 1) {
      state = profileShardStep(state, { type: "open" });
      assert.deepEqual(state, { status: "connected", senderId: `s${i}`, attempt: i });
    }
    state = profileShardStep(state, { type: "close" });
    assert.deepEqual(state, {
      status: "reconnecting",
      attempt: i + 1,
      delayMs: expectedDelays[i],
    });
    state = profileShardStep(state, { type: "retry", senderId: `s${i + 1}` });
    assert.deepEqual(state, { status: "connecting", attempt: i + 1, senderId: `s${i + 1}` });
  }

  // Browser comes online while backing off: resets attempt to 0
  state = profileShardStep(state, { type: "close" });
  assert.equal(state.status, "reconnecting");
  state = profileShardStep(state, { type: "online", senderId: "s-online" });
  assert.deepEqual(state, { status: "connecting", attempt: 0, senderId: "s-online" });

  // Open -> close without synced escalates, then open -> synced -> drop resets to attempt 1 (1_000 ms)
  state = profileShardStep(state, { type: "open" });
  assert.deepEqual(state, { status: "connected", senderId: "s-online", attempt: 0 });
  state = profileShardStep(state, { type: "close" });
  assert.deepEqual(state, { status: "reconnecting", attempt: 1, delayMs: 1_000 });
  state = profileShardStep(state, { type: "retry", senderId: "s-retry" });
  state = profileShardStep(state, { type: "open" });
  assert.deepEqual(state, { status: "connected", senderId: "s-retry", attempt: 1 });
  state = profileShardStep(state, { type: "synced" });
  assert.deepEqual(state, { status: "connected", senderId: "s-retry", attempt: 0 });
  state = profileShardStep(state, { type: "close" });
  assert.deepEqual(state, { status: "reconnecting", attempt: 1, delayMs: 1_000 });
});

test("profileGrantRenewDelayMs renews 2 minutes before expiry and clamps at 5s", () => {
  assert.equal(PROFILE_GRANT_RENEW_LEAD_MS, 2 * 60 * 1000);
  assert.equal(PROFILE_GRANT_MIN_RENEW_DELAY_MS, 5_000);

  const now = 1_700_000_000_000;
  // Standard 15-minute grant renews after 13 minutes
  assert.equal(profileGrantRenewDelayMs(now + 15 * 60 * 1000, now), 13 * 60 * 1000);
  // Boundary right at lead + min delay
  assert.equal(profileGrantRenewDelayMs(now + PROFILE_GRANT_RENEW_LEAD_MS + 5_000, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now + PROFILE_GRANT_RENEW_LEAD_MS + 5_001, now), 5_001);
  // Within lead window or already expired -> clamped to 5_000 ms
  assert.equal(profileGrantRenewDelayMs(now + PROFILE_GRANT_RENEW_LEAD_MS + 4_999, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now + PROFILE_GRANT_RENEW_LEAD_MS, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now + 30_000, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now - 60_000, now), 5_000);
  // Non-finite inputs clamp safely to minimum delay
  assert.equal(profileGrantRenewDelayMs(Number.NaN, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now + 900_000, Number.NaN), 5_000);
  assert.equal(profileGrantRenewDelayMs(Infinity, now), 5_000);
  assert.equal(profileGrantRenewDelayMs(now + 900_000, -Infinity), 5_000);
});

test("profileGrantStep covers every state × event transition", () => {
  const idle = PROFILE_GRANT_IDLE;
  const admittingClean = Object.freeze({
    status: "admitting",
    dirty: false,
    attempt: 1,
    exp: null,
  });
  const admittingDirty = Object.freeze({
    status: "admitting",
    dirty: true,
    attempt: 2,
    exp: 500_000,
  });
  const granted = Object.freeze({ status: "granted", exp: 1_000_000, attempt: 1 });
  const renewingClean = Object.freeze({
    status: "renewing",
    exp: 1_000_000,
    dirty: false,
    attempt: 1,
  });
  const renewingDirty = Object.freeze({
    status: "renewing",
    exp: 1_000_000,
    dirty: true,
    attempt: 2,
  });
  const retryingAdmit = Object.freeze({
    status: "retrying",
    attempt: 2,
    delayMs: 2_000,
    exp: 500_000,
    renewAll: false,
  });
  const retryingRenew = Object.freeze({
    status: "retrying",
    attempt: 2,
    delayMs: 2_000,
    exp: 1_000_000,
    renewAll: true,
  });
  const revoked = PROFILE_GRANT_REVOKED;

  const states = [
    ["idle", idle],
    ["admitting(clean)", admittingClean],
    ["admitting(dirty)", admittingDirty],
    ["granted", granted],
    ["renewing(clean)", renewingClean],
    ["renewing(dirty)", renewingDirty],
    ["retrying(admit)", retryingAdmit],
    ["retrying(renew)", retryingRenew],
    ["revoked", revoked],
  ];

  const events = [
    ["targets_changed", { type: "targets_changed" }],
    ["admitted(exp)", { type: "admitted", exp: 2_000_000 }],
    ["admitted(null)", { type: "admitted", exp: null }],
    ["renew_due", { type: "renew_due" }],
    ["retry", { type: "retry" }],
    ["online", { type: "online" }],
    ["failed", { type: "failed" }],
    ["rejected", { type: "rejected" }],
    ["revoked", { type: "revoked" }],
    ["reset", { type: "reset" }],
  ];

  const expected = {
    idle: {
      targets_changed: { status: "admitting", dirty: false, attempt: 0, exp: null },
      "admitted(exp)": idle,
      "admitted(null)": idle,
      renew_due: idle,
      retry: idle,
      online: idle,
      failed: idle,
      rejected: { status: "retrying", attempt: 1, delayMs: 1_000, exp: null, renewAll: false },
      revoked: { status: "revoked" },
      reset: idle,
    },
    "admitting(clean)": {
      targets_changed: { status: "admitting", dirty: true, attempt: 1, exp: null },
      "admitted(exp)": { status: "granted", exp: 2_000_000, attempt: 1 },
      "admitted(null)": { status: "idle" },
      renew_due: admittingClean,
      retry: admittingClean,
      online: admittingClean,
      failed: { status: "retrying", attempt: 2, delayMs: 2_000, exp: null, renewAll: false },
      rejected: { status: "retrying", attempt: 2, delayMs: 2_000, exp: null, renewAll: false },
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    "admitting(dirty)": {
      targets_changed: { status: "admitting", dirty: true, attempt: 2, exp: 500_000 },
      "admitted(exp)": { status: "admitting", dirty: false, attempt: 0, exp: 2_000_000 },
      "admitted(null)": { status: "admitting", dirty: false, attempt: 0, exp: null },
      renew_due: admittingDirty,
      retry: admittingDirty,
      online: admittingDirty,
      failed: { status: "retrying", attempt: 3, delayMs: 4_000, exp: 500_000, renewAll: false },
      rejected: { status: "retrying", attempt: 3, delayMs: 4_000, exp: 500_000, renewAll: false },
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    granted: {
      targets_changed: { status: "admitting", dirty: false, attempt: 0, exp: 1_000_000 },
      "admitted(exp)": granted,
      "admitted(null)": granted,
      renew_due: { status: "renewing", exp: 1_000_000, dirty: false, attempt: 0 },
      retry: granted,
      online: granted,
      failed: granted,
      rejected: {
        status: "retrying",
        attempt: 2,
        delayMs: 2_000,
        exp: 1_000_000,
        renewAll: false,
      },
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    "renewing(clean)": {
      targets_changed: { status: "renewing", exp: 1_000_000, dirty: true, attempt: 1 },
      "admitted(exp)": { status: "granted", exp: 2_000_000, attempt: 1 },
      "admitted(null)": { status: "idle" },
      renew_due: renewingClean,
      retry: renewingClean,
      online: renewingClean,
      failed: { status: "retrying", attempt: 2, delayMs: 2_000, exp: 1_000_000, renewAll: true },
      rejected: { status: "retrying", attempt: 2, delayMs: 2_000, exp: 1_000_000, renewAll: true },
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    "renewing(dirty)": {
      targets_changed: { status: "renewing", exp: 1_000_000, dirty: true, attempt: 2 },
      "admitted(exp)": { status: "admitting", dirty: false, attempt: 0, exp: 2_000_000 },
      "admitted(null)": { status: "admitting", dirty: false, attempt: 0, exp: null },
      renew_due: renewingDirty,
      retry: renewingDirty,
      online: renewingDirty,
      failed: { status: "retrying", attempt: 3, delayMs: 4_000, exp: 1_000_000, renewAll: true },
      rejected: { status: "retrying", attempt: 3, delayMs: 4_000, exp: 1_000_000, renewAll: true },
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    "retrying(admit)": {
      targets_changed: { status: "admitting", dirty: false, attempt: 0, exp: 500_000 },
      "admitted(exp)": retryingAdmit,
      "admitted(null)": retryingAdmit,
      renew_due: { status: "retrying", attempt: 2, delayMs: 2_000, exp: 500_000, renewAll: true },
      retry: { status: "admitting", dirty: false, attempt: 2, exp: 500_000 },
      online: { status: "admitting", dirty: false, attempt: 0, exp: 500_000 },
      failed: retryingAdmit,
      rejected: retryingAdmit,
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    "retrying(renew)": {
      targets_changed: { status: "admitting", dirty: false, attempt: 0, exp: 1_000_000 },
      "admitted(exp)": retryingRenew,
      "admitted(null)": retryingRenew,
      renew_due: retryingRenew,
      retry: { status: "renewing", exp: 1_000_000, dirty: false, attempt: 2 },
      online: { status: "renewing", exp: 1_000_000, dirty: false, attempt: 0 },
      failed: retryingRenew,
      rejected: retryingRenew,
      revoked: { status: "revoked" },
      reset: { status: "idle" },
    },
    revoked: {
      targets_changed: revoked,
      "admitted(exp)": revoked,
      "admitted(null)": revoked,
      renew_due: revoked,
      retry: revoked,
      online: revoked,
      failed: revoked,
      rejected: revoked,
      revoked: revoked,
      reset: { status: "idle" },
    },
  };

  for (const [stateName, state] of states) {
    for (const [eventName, event] of events) {
      const next = profileGrantStep(state, event);
      assert.deepEqual(next, expected[stateName][eventName], `${stateName} × ${eventName}`);
    }
  }
});

test("profileGrantStep end-to-end lifecycle: dirty coalescing, retry backoff, revocation and reset", () => {
  let state = PROFILE_GRANT_IDLE;

  // Targets arrive while first admit is in flight -> coalesces into one follow-up admit
  state = profileGrantStep(state, { type: "targets_changed" });
  assert.deepEqual(state, { status: "admitting", dirty: false, attempt: 0, exp: null });
  state = profileGrantStep(state, { type: "targets_changed" });
  assert.deepEqual(state, { status: "admitting", dirty: true, attempt: 0, exp: null });
  state = profileGrantStep(state, { type: "admitted", exp: 10_000 });
  assert.deepEqual(state, { status: "admitting", dirty: false, attempt: 0, exp: 10_000 });
  state = profileGrantStep(state, { type: "admitted", exp: 20_000 });
  assert.deepEqual(state, { status: "granted", exp: 20_000, attempt: 0 });

  // Failed renewal preserves current grant expiry and backs off before retrying
  state = profileGrantStep(state, { type: "renew_due" });
  assert.deepEqual(state, { status: "renewing", exp: 20_000, dirty: false, attempt: 0 });
  state = profileGrantStep(state, { type: "failed" });
  assert.deepEqual(state, {
    status: "retrying",
    attempt: 1,
    delayMs: 1_000,
    exp: 20_000,
    renewAll: true,
  });
  state = profileGrantStep(state, { type: "retry" });
  assert.deepEqual(state, { status: "renewing", exp: 20_000, dirty: false, attempt: 1 });
  state = profileGrantStep(state, { type: "admitted", exp: 30_000 });
  assert.deepEqual(state, { status: "granted", exp: 30_000, attempt: 1 });

  // Revocation sticks until explicit reset (page/reader change)
  state = profileGrantStep(state, { type: "revoked" });
  assert.deepEqual(state, { status: "revoked" });
  state = profileGrantStep(state, { type: "targets_changed" });
  assert.deepEqual(state, { status: "revoked" });
  state = profileGrantStep(state, { type: "renew_due" });
  assert.deepEqual(state, { status: "revoked" });
  state = profileGrantStep(state, { type: "reset" });
  assert.deepEqual(state, { status: "idle" });
});

test("profileGrantStep backs off further each time the host rejects a fresh grant", () => {
  let state = profileGrantStep(PROFILE_GRANT_IDLE, { type: "targets_changed" });
  const delays = [];
  for (let i = 0; i < 4; i++) {
    state = profileGrantStep(state, { type: "admitted", exp: 900_000 });
    state = profileGrantStep(state, { type: "rejected" });
    delays.push(state.delayMs);
    state = profileGrantStep(state, { type: "retry" });
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000]);
});
