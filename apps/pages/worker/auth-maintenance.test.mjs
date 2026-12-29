import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { authSweepMachine, runAuthMaintenance } from "./auth-maintenance.ts";
import { runTable } from "../shared/machine-test.ts";
import { runScheduled } from "./scheduled.ts";
import { AUTH_CRON, USAGE_CRON, scheduledTasks } from "../shared/schedule.ts";

// Actual SQLite behind the D1 surface the sweep uses; batches are transactions.
class SqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const connection = this.sqlite;
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => connection.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: connection.prepare(sql).all(...values) }),
      run: async () => {
        const result = connection.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
      execute: () => {
        const result = connection.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    });
    return build();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  exec(sql, ...values) {
    this.sqlite.prepare(sql).run(...values);
  }
  count(table, where = "1") {
    return Number(this.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n);
  }
  ids(table, key) {
    return this.sqlite
      .prepare(`SELECT ${key} AS id FROM ${table} ORDER BY ${key}`)
      .all()
      .map((row) => row.id);
  }
}

const NOW = 1_800_000_000; // seconds
const NOW_MS = NOW * 1000;
const quiet = () => {};

async function fixture() {
  const db = new SqliteD1();
  const env = { DB: db };
  // An empty run creates every schema the sweep touches.
  await runAuthMaintenance(env, { now: NOW_MS, log: quiet });
  return { db, env };
}
function session(db, id, idle, absolute) {
  db.exec(
    `INSERT INTO oidc_server_sessions (id, context, session_json, sealed, access_expires_at,
    idle_expires_at, absolute_expires_at) VALUES (?, 'c', '{}', 's', ?, ?, ?)`,
    id,
    idle,
    idle,
    absolute,
  );
}
function authsuLogin(db, id, expiresAt) {
  db.exec(
    `INSERT INTO authsu_login_transactions (state_hash, binding_hash, sealed, expires_at)
    VALUES (?, 'b', 's', ?)`,
    id,
    expiresAt,
  );
}

test("expired auth rows go and live rows stay", async () => {
  const { db, env } = await fixture();
  session(db, "session-idle", NOW - 1, NOW + 1000);
  session(db, "session-absolute", NOW + 1000, NOW);
  session(db, "session-live", NOW + 60, NOW + 1000);
  authsuLogin(db, "authsu-expired", NOW);
  authsuLogin(db, "authsu-live", NOW + 60);

  const logs = [];
  const state = await runAuthMaintenance(env, { now: NOW_MS, log: (r) => logs.push(r) });

  assert.equal(state.outcome, "complete");
  assert.deepEqual(db.ids("oidc_server_sessions", "id"), ["session-live"]);
  assert.deepEqual(db.ids("authsu_login_transactions", "state_hash"), ["authsu-live"]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].rows, 3);
  assert.equal(logs[0].counts.oidc_server_sessions, 2);
  assert.equal(logs[0].counts.authsu_login_transactions, 1);
  // Counts and enums only: no row ids or hashes.
  const text = JSON.stringify(logs);
  for (const secret of ["authsu-expired", "session-idle"])
    assert.equal(text.includes(secret), false, secret);
});

test("the row budget bounds each run and the next run resumes where it stopped", async () => {
  const { db, env } = await fixture();
  for (let i = 0; i < 7; i++) session(db, `session-${i}`, NOW - 1, NOW + 100);
  for (let i = 0; i < 3; i++) authsuLogin(db, `authsu-${i}`, NOW - i);
  const logs = [];
  const options = { now: NOW_MS, rowBudget: 5, batchLimit: 2, log: (r) => logs.push(r) };

  const runs = [];
  for (let i = 0; i < 6 && runs.at(-1)?.outcome !== "complete"; i++)
    runs.push(await runAuthMaintenance(env, options));

  assert.deepEqual(
    runs.map((run) => run.outcome),
    ["row_budget", "row_budget", "complete"],
  );
  for (const log of logs) assert.ok(log.rows <= 5, `run deleted ${log.rows}`);
  // Phases take one batch per turn, so the first run reaches the last phase.
  assert.deepEqual(logs[0].counts, {
    oidc_server_sessions: 3,
    authsu_login_transactions: 2,
  });
  assert.equal(logs[0].next_phase, "authsu_login_transactions");
  assert.equal(db.count("oidc_server_sessions"), 0);
  assert.equal(db.count("authsu_login_transactions"), 0);
  assert.equal(
    logs.reduce((total, log) => total + log.rows, 0),
    10,
  );
  assert.ok(logs.every((log) => log.cursor === "written"));
});

test("a persisted profile picture cursor falls back to the first phase", async () => {
  const { db, env } = await fixture();
  db.exec(
    "UPDATE pages_auth_maintenance SET next_phase = ?, generation = ?",
    "pages_profile_pictures",
    42,
  );
  session(db, "expired", NOW, NOW + 100);

  const state = await runAuthMaintenance(env, {
    now: NOW_MS,
    rowBudget: 1,
    batchLimit: 1,
    log: quiet,
  });

  assert.equal(state.outcome, "row_budget");
  assert.deepEqual(state.counts, { oidc_server_sessions: 1 });
  assert.equal(state.nextPhase, "authsu_login_transactions");
  assert.equal(state.cursor, "written");
  const cursor = db.sqlite
    .prepare("SELECT next_phase, generation FROM pages_auth_maintenance")
    .get();
  assert.equal(cursor.next_phase, "authsu_login_transactions");
  assert.equal(cursor.generation, 43);
  assert.equal(
    db.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE name = ?")
      .get("pages_profile_pictures"),
    undefined,
  );
});

test("a table with a standing backlog does not starve the phases after it", async () => {
  const db = new SqliteD1();
  const ran = [];
  const phases = [
    { name: "backlog", run: async (_env, { limit }) => (ran.push("backlog"), limit) },
    { name: "small", run: async () => (ran.push("small"), 0) },
  ];
  const state = await runAuthMaintenance(
    { DB: db },
    { now: NOW_MS, phases, rowBudget: 4, batchLimit: 2, log: quiet },
  );
  assert.equal(state.outcome, "row_budget");
  assert.deepEqual(ran, ["backlog", "small", "backlog"]);
});

test("the time budget stops between statements and the next run resumes there", async () => {
  const { db, env } = await fixture();
  for (let i = 0; i < 4; i++) session(db, `session-${i}`, NOW - 1, NOW + 100);
  let time = 0;
  const clock = () => (time += 10);
  const first = await runAuthMaintenance(env, {
    now: NOW_MS,
    clock,
    timeBudgetMs: 25,
    batchLimit: 2,
    log: quiet,
  });
  // Deadline 35: sessions at t=20, authsu logins at t=30, stop at t=40.
  assert.equal(first.outcome, "time_budget");
  assert.deepEqual(first.counts, { oidc_server_sessions: 2 });
  assert.equal(first.nextPhase, "oidc_server_sessions");
  const second = await runAuthMaintenance(env, { now: NOW_MS, batchLimit: 2, log: quiet });
  assert.equal(second.outcome, "complete");
  assert.deepEqual(second.counts, { oidc_server_sessions: 2 });
  assert.equal(db.count("oidc_server_sessions"), 0);
});

test("a failing phase does not stop the others, and the run rejects after logging", async () => {
  const db = new SqliteD1();
  const env = { DB: db };
  const ran = [];
  const phases = ["a", "b", "c"].map((name) => ({
    name,
    run: async () => {
      ran.push(name);
      if (name === "b") throw new Error("D1 said token_hash = 'secret'");
      return name === "c" ? 1 : 0;
    },
  }));
  const logs = [];
  await assert.rejects(
    runAuthMaintenance(env, { now: NOW_MS, phases, log: (r) => logs.push(r) }),
    (error) => error.message === "Auth maintenance failed",
  );
  assert.deepEqual(ran, ["a", "b", "c"]);
  assert.equal(logs[0].outcome, "complete");
  assert.deepEqual(logs[0].failed, { b: "Error" });
  assert.deepEqual(logs[0].counts, { c: 1 });
  assert.equal(JSON.stringify(logs).includes("secret"), false);
});

test("a stale run cannot rewind the cursor", async () => {
  const db = new SqliteD1();
  const env = { DB: db };
  const phases = ["a", "b"].map((name) => ({ name, run: async () => 0 }));
  const logs = [];
  // Another run moves the cursor while this one sweeps.
  phases[0].run = async () => {
    db.exec("UPDATE pages_auth_maintenance SET next_phase = 'b', generation = generation + 1");
    return 0;
  };
  await runAuthMaintenance(env, { now: NOW_MS, phases, log: (r) => logs.push(r) });
  assert.equal(logs[0].cursor, "superseded");
  assert.equal(
    db.sqlite.prepare("SELECT next_phase FROM pages_auth_maintenance").get().next_phase,
    "b",
  );
});

test("the auth sweep machine covers every state and event", async () => {
  const phases = ["a", "b", "c"];
  const run = { phases, batchLimit: 5, settled: [], rowsLeft: 10, counts: {}, failed: {} };
  const deleting = (phase, overrides = {}) => ({
    name: "deleting",
    ...run,
    phase,
    limit: 5,
    ...overrides,
  });
  const del = (phase, limit = 5) => ({ type: "delete", phase, limit });
  const persisting = (outcome, nextPhase, counts = {}, failed = {}) => ({
    name: "persisting",
    outcome,
    nextPhase,
    counts,
    failed,
  });
  const persist = (nextPhase) => ({ type: "persist", nextPhase });
  const start = (phase, rowBudget = 10) => ({
    type: "start",
    phases,
    phase,
    rowBudget,
    batchLimit: 5,
  });
  await runTable(authSweepMachine, [
    {
      case: "sweep",
      label: "a run starts at the cursor's phase with one batch",
      state: { name: "idle" },
      event: start(1),
      expect: { state: deleting(1), effects: [del("b")] },
    },
    {
      case: "no-budget",
      label: "a run without a row budget only writes the cursor back",
      state: { name: "idle" },
      event: start(2, 0),
      expect: { state: persisting("row_budget", "c"), effects: [persist("c")] },
    },
    {
      case: "full-batch",
      label: "a full batch keeps the phase in rotation and passes the turn",
      state: deleting(1),
      event: { type: "deleted", changes: 5 },
      expect: {
        state: deleting(2, { rowsLeft: 5, counts: { b: 5 } }),
        effects: [del("c")],
      },
    },
    {
      case: "drained",
      label: "a short batch settles the phase, and settled phases lose their turn",
      state: deleting(1, { settled: [2] }),
      event: { type: "deleted", changes: 0 },
      expect: {
        state: deleting(0, { settled: [2, 1] }),
        effects: [del("a")],
      },
    },
    {
      case: "all-settled",
      label: "when every phase has drained, the run is complete",
      state: deleting(0, { settled: [1, 2], counts: { b: 3 } }),
      event: { type: "deleted", changes: 2 },
      expect: {
        state: persisting("complete", "a", { a: 2, b: 3 }),
        effects: [persist("a")],
      },
    },
    {
      case: "budget-spent",
      label: "the row budget stops the run and the next turn's phase is saved",
      state: deleting(1, { rowsLeft: 5 }),
      event: { type: "deleted", changes: 5 },
      expect: { state: persisting("row_budget", "c", { b: 5 }), effects: [persist("c")] },
    },
    {
      label: "the time budget stops the run before the due batch",
      state: deleting(1, { counts: { a: 1 } }),
      event: { type: "deadline" },
      expect: { state: persisting("time_budget", "b", { a: 1 }), effects: [persist("b")] },
    },
    {
      case: "others-left",
      label: "a failed batch settles its phase by error name and the others carry on",
      state: deleting(1),
      event: { type: "failed", error: "TypeError" },
      expect: {
        state: deleting(2, { settled: [1], failed: { b: "TypeError" } }),
        effects: [del("c")],
      },
    },
    {
      case: "all-settled",
      label: "a failure in the last open phase completes the run",
      state: deleting(1, { settled: [0, 2] }),
      event: { type: "failed", error: "Error" },
      expect: {
        state: persisting("complete", "a", {}, { b: "Error" }),
        effects: [persist("a")],
      },
    },
    {
      case: "written",
      label: "the cursor write lands",
      state: persisting("complete", "a", { a: 1 }),
      event: { type: "persisted", written: true },
      expect: {
        state: {
          name: "done",
          outcome: "complete",
          nextPhase: "a",
          counts: { a: 1 },
          failed: {},
          cursor: "written",
        },
        effects: [{ type: "report" }],
      },
    },
    {
      case: "superseded",
      label: "a newer run moved the cursor first",
      state: persisting("row_budget", "b"),
      event: { type: "persisted", written: false },
      expect: {
        state: {
          name: "done",
          outcome: "row_budget",
          nextPhase: "b",
          counts: {},
          failed: {},
          cursor: "superseded",
        },
        effects: [{ type: "report" }],
      },
    },
    {
      label: "a failed cursor write is reported",
      state: persisting("time_budget", "b"),
      event: { type: "persistFailed" },
      expect: {
        state: {
          name: "done",
          outcome: "time_budget",
          nextPhase: "b",
          counts: {},
          failed: {},
          cursor: "failed",
        },
        effects: [{ type: "report" }],
      },
    },
  ]);
});

test("scheduled tasks run independently and the handler still reports failure", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(JSON.parse(line)));
  const ran = [];
  const tasks = {
    usage: async () => {
      ran.push("usage");
      throw new Error("usage table missing for user@example.com");
    },
    auth: async () => ran.push("auth"),
  };
  await assert.rejects(
    runScheduled({ cron: USAGE_CRON }, {}, tasks),
    /Scheduled maintenance failed: usage/,
  );
  assert.deepEqual(ran, ["usage", "auth"]);
  assert.deepEqual(warnings, [
    { event: "pages.scheduled_task_failed", task: "usage", error: "Error" },
  ]);

  ran.length = 0;
  tasks.usage = async () => ran.push("usage");
  tasks.auth = async () => {
    ran.push("auth");
    throw new Error("auth");
  };
  await assert.rejects(runScheduled({ cron: USAGE_CRON }, {}, tasks), /failed: auth/);
  assert.deepEqual(ran, ["usage", "auth"]);

  ran.length = 0;
  tasks.auth = async () => ran.push("auth");
  await runScheduled({ cron: AUTH_CRON }, {}, tasks);
  assert.deepEqual(ran, ["auth"], "the hourly cron skips the daily usage rollup");
});

test("cron selection keeps the daily usage rollup on any non-auth trigger", () => {
  const daily = {
    usage: true,
    auth: true,
    authsuBackfill: false,
    blockStats: false,
    orgQuotaSeed: false,
  };
  assert.deepEqual(scheduledTasks(USAGE_CRON), daily);
  assert.deepEqual(scheduledTasks(AUTH_CRON), {
    usage: false,
    auth: true,
    authsuBackfill: true,
    blockStats: true,
    orgQuotaSeed: true,
  });
  assert.deepEqual(scheduledTasks(undefined), daily);
  assert.deepEqual(scheduledTasks("unknown"), daily);
});

test("authsu backfill runs only hourly and its failure does not stop other tasks", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(JSON.parse(line)));
  const env = {};
  const ran = [];
  const tasks = {
    auth: async () => ran.push("auth"),
    authsuBackfill: async (receivedEnv) => {
      assert.equal(receivedEnv, env);
      ran.push("authsuBackfill");
      throw new Error("backfill failed");
    },
    blockStats: async () => ran.push("blockStats"),
    orgQuotaSeed: async () => ran.push("orgQuotaSeed"),
  };

  await assert.rejects(runScheduled({ cron: AUTH_CRON }, env, tasks), /failed: authsuBackfill/);
  assert.deepEqual(ran, ["auth", "authsuBackfill", "blockStats", "orgQuotaSeed"]);
  assert.deepEqual(warnings, [
    { event: "pages.scheduled_task_failed", task: "authsuBackfill", error: "Error" },
  ]);

  for (const controller of [{ cron: USAGE_CRON }, {}, null, { cron: "unknown" }]) {
    ran.length = 0;
    await runScheduled(controller, env, tasks);
    assert.deepEqual(ran, ["auth"]);
  }
});

test("a Worker without the auth database skips the sweep", async () => {
  const state = await runAuthMaintenance({}, { log: quiet });
  assert.equal(state.outcome, "unavailable");
});

test("expired authsu login transactions are swept with indexed expiry queries", async () => {
  const { db, env } = await fixture();
  authsuLogin(db, "authsu-expired", NOW);
  authsuLogin(db, "authsu-live", NOW + 60);

  const state = await runAuthMaintenance(env, { now: NOW_MS, log: quiet });
  assert.equal(state.outcome, "complete");
  assert.deepEqual(db.ids("authsu_login_transactions", "state_hash"), ["authsu-live"]);
  assert.equal(state.counts.authsu_login_transactions, 1);

  const authsuPlan = db.sqlite
    .prepare(
      "EXPLAIN QUERY PLAN SELECT state_hash FROM authsu_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT 10",
    )
    .all(NOW)
    .map((row) => row.detail)
    .join(" ");
  assert.match(authsuPlan, /authsu_login_transactions_expiry/);
});
