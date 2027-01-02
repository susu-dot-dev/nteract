// The shared list_projects request: every state × event through the pure
// machine, then ProjectList's interpretation of it.
import test from "node:test";
import assert from "node:assert/strict";
import { runTable } from "../shared/machine-test.ts";
import { ProjectList, REJECT, partitionProjects, projectListMachine } from "./project-list.ts";

const idle = { name: "idle" };
const loading = (principal = "alice", key = "k1") => ({ name: "loading", principal, key });
const ready = (principal = "alice", verified = true) => ({ name: "ready", principal, verified });
const refreshing = (principal = "alice", key = "k1", verified = true) => ({
  name: "refreshing",
  principal,
  key,
  verified,
});
const failed = (principal = "alice") => ({ name: "failed", principal });
const request = (principal = "alice", key = "k2", fresh = false) => ({
  type: "request",
  principal,
  key,
  fresh,
});
const fetch = (key) => ({ type: "fetch", key });
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });

const ROWS = [
  {
    label: "the first request for an account asks list_projects",
    state: idle,
    event: request("alice", "k1"),
    expect: { state: loading("alice", "k1"), effects: [fetch("k1")] },
  },
  {
    label: "another screen's request joins the one in flight",
    case: "join",
    state: loading(),
    event: request(),
    expect: rejected(loading(), REJECT.joined),
  },
  {
    label: "a create this tab made asks again rather than trust the request in flight",
    case: "fresh",
    state: loading(),
    event: request("alice", "k2", true),
    expect: { state: loading("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account's request starts over",
    case: "account",
    state: loading(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "a later visit lists again with the Projects still shown",
    case: "same",
    state: ready(),
    event: request(),
    expect: { state: refreshing("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account never sees the Projects listed",
    case: "account",
    state: ready(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "a request during a refresh joins it",
    case: "join",
    state: refreshing(),
    event: request(),
    expect: rejected(refreshing(), REJECT.joined),
  },
  {
    label: "a move this tab made supersedes the refresh in flight",
    case: "fresh",
    state: refreshing(),
    event: request("alice", "k2", true),
    expect: { state: refreshing("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account during a refresh starts over",
    case: "account",
    state: refreshing(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "nothing answers before a request",
    state: idle,
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(idle, REJECT.idle),
  },
  {
    label: "the first answer shows",
    case: "current",
    state: loading(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: { state: ready(), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a superseded answer never shows",
    case: "stale",
    state: loading("alice", "k2"),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(loading("alice", "k2"), REJECT.stale),
  },
  {
    label: "an answer after the last one settled is ignored",
    state: ready(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(ready(), REJECT.idle),
  },
  {
    label: "a refresh's answer replaces the Projects",
    case: "current",
    state: refreshing(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: { state: ready(), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a superseded refresh never shows",
    case: "stale",
    state: refreshing("alice", "k2"),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(refreshing("alice", "k2"), REJECT.stale),
  },
  {
    label: "a failure before any request is ignored",
    state: idle,
    event: { type: "failed", key: "k1" },
    expect: rejected(idle, REJECT.idle),
  },
  {
    label: "a failed first request has nothing to fall back on",
    case: "current",
    state: loading(),
    event: { type: "failed", key: "k1" },
    expect: { state: failed(), effects: [] },
  },
  {
    label: "a superseded first request's failure changes nothing",
    case: "stale",
    state: loading("alice", "k2"),
    event: { type: "failed", key: "k1" },
    expect: rejected(loading("alice", "k2"), REJECT.stale),
  },
  {
    label: "a failure after the last answer is ignored",
    state: ready(),
    event: { type: "failed", key: "k1" },
    expect: rejected(ready(), REJECT.idle),
  },
  {
    label: "a failed refresh keeps the Projects listed",
    case: "kept",
    state: refreshing(),
    event: { type: "failed", key: "k1" },
    expect: { state: ready(), effects: [] },
  },
  {
    label: "a failed refresh drops Projects an answer naming no account listed",
    case: "dropped",
    state: refreshing("alice", "k1", false),
    event: { type: "failed", key: "k1" },
    expect: { state: failed(), effects: [{ type: "clear" }] },
  },
  {
    label: "an answer naming no account shows, unverified",
    case: "current",
    state: loading(),
    event: { type: "loaded", key: "k1", verified: false },
    expect: { state: ready("alice", false), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a refresh carries whether what's listed was verified",
    case: "same",
    state: ready("alice", false),
    event: request(),
    expect: { state: refreshing("alice", "k2", false), effects: [fetch("k2")] },
  },
  {
    label: "a superseded refresh's failure changes nothing",
    case: "stale",
    state: refreshing("alice", "k2"),
    event: { type: "failed", key: "k1" },
    expect: rejected(refreshing("alice", "k2"), REJECT.stale),
  },
  {
    label: "a retry after a failure loads again",
    case: "same",
    state: failed(),
    event: request(),
    expect: { state: loading("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account doesn't start from this one's failure",
    case: "account",
    state: failed(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  ...[
    { type: "loaded", key: "k1", verified: true },
    { type: "failed", key: "k1" },
  ].map((event) => ({
    label: `a late ${event.type} after the failure is ignored`,
    state: failed(),
    event,
    expect: rejected(failed(), REJECT.idle),
  })),
  {
    label: "with no request coming, a list nobody asked for reads as failed",
    state: idle,
    event: { type: "abandoned", principal: "alice" },
    expect: { state: failed(), effects: [] },
  },
  ...[loading(), ready(), refreshing(), failed()].map((state) => ({
    label: `abandoning changes nothing once ${state.name}`,
    state,
    event: { type: "abandoned", principal: "alice" },
    expect: rejected(state, REJECT.settled),
  })),
  ...[idle, loading(), ready(), refreshing(), failed()].map((state) => ({
    label: `signing out from ${state.name} forgets the Projects`,
    state,
    event: { type: "reset" },
    expect: { state: idle, effects: [{ type: "clear" }] },
  })),
];

test("the project-list table covers every state and event", async () => {
  assert.deepEqual(await runTable(projectListMachine, ROWS), {
    rows: 38,
    pairs: 25,
    unreachable: 0,
    cases: 19,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const calls = [];
  const others = [];
  let n = 0;
  const list = new ProjectList({
    call: (operation, args) => {
      const reply = deferred();
      calls.push({ operation, args, ...reply });
      return reply.promise;
    },
    newKey: () => `k${++n}`,
    onOtherAccount: () => others.push(true),
  });
  return { list, calls, others, shown: () => list.store.snapshot() };
}

function resolvePair(
  calls,
  start,
  orgAnswer,
  legacyAnswer = { projects: [], next_cursor: null, principal: orgAnswer?.principal },
) {
  calls[start].resolve(orgAnswer);
  calls[start + 1].resolve(legacyAnswer);
}
function rejectPair(calls, start, error) {
  calls[start].reject(error);
  calls[start + 1].reject(error);
}

test("screens asking at once share one dual list_projects pair", async () => {
  const { list, calls, shown } = harness();
  const filter = list.request("alice");
  const projectsView = list.request("alice");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, { limit: 100, legacy: false });
  assert.deepEqual(calls[1].args, { limit: 100, legacy: true });
  assert.equal(filter, projectsView, "both wait on the same answer");
  assert.equal(shown().status, "loading");
  resolvePair(
    calls,
    0,
    { projects: [{ project_id: "org_1", legacy: false }], next_cursor: null, principal: "alice" },
    { projects: [{ project_id: "leg_1", legacy: true }], next_cursor: null, principal: "alice" },
  );
  assert.deepEqual((await filter).projects, [
    { project_id: "org_1", legacy: false },
    { project_id: "leg_1", legacy: true },
  ]);
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [
      { project_id: "org_1", legacy: false },
      { project_id: "leg_1", legacy: true },
    ],
    orgProjects: [{ project_id: "org_1", legacy: false }],
    legacyProjects: [{ project_id: "leg_1", legacy: true }],
    status: "ready",
  });
  assert.equal(list.isOrgProject("org_1"), true);
  assert.equal(list.isOrgProject("leg_1"), false);
  assert.equal(list.isLegacyProject("leg_1"), true);
  // A later visit asks again; the Projects stay while it does.
  list.request("alice");
  assert.equal(calls.length, 4);
  assert.equal(shown().projects.length, 2);
});

test("partitionProjects deduplicates untagged mock responses and keeps explicit tags", () => {
  const sameUntagged = partitionProjects(
    [{ project_id: "p1", title: "Alpha" }],
    [{ project_id: "p1", title: "Alpha" }],
  );
  assert.deepEqual(sameUntagged, {
    projects: [{ project_id: "p1", title: "Alpha" }],
    orgProjects: [{ project_id: "p1", title: "Alpha" }],
    legacyProjects: [],
  });
  const tagged = partitionProjects(
    [
      { project_id: "org_1", legacy: false },
      { project_id: "stray_leg", legacy: true },
    ],
    [
      { project_id: "leg_1", legacy: true },
      { project_id: "stray_org", legacy: false },
      { project_id: "untagged_leg" },
    ],
  );
  assert.deepEqual(
    tagged.orgProjects.map((p) => [p.project_id, p.legacy]),
    [
      ["org_1", false],
      ["stray_org", false],
    ],
  );
  assert.deepEqual(
    tagged.legacyProjects.map((p) => [p.project_id, p.legacy]),
    [
      ["leg_1", true],
      ["untagged_leg", true],
      ["stray_leg", true],
    ],
  );
});

test("requestPart shares the same in-flight dual pair between org and legacy halves", async () => {
  const { list, calls } = harness();
  const orgP = list.requestPart("alice", false);
  const legacyP = list.requestPart("alice", true);
  assert.equal(calls.length, 2, "only one pair fired");
  resolvePair(
    calls,
    0,
    { projects: [{ project_id: "org_1", legacy: false }], principal: "alice" },
    { projects: [{ project_id: "leg_1", legacy: true }], principal: "alice" },
  );
  assert.deepEqual((await orgP).projects, [{ project_id: "org_1", legacy: false }]);
  assert.deepEqual((await legacyP).projects, [{ project_id: "leg_1", legacy: true }]);
});

test("a fresh request supersedes the one in flight, whose answer never shows", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  const fresh = list.request("alice", { fresh: true });
  assert.equal(calls.length, 4);
  resolvePair(calls, 2, { projects: [{ project_id: "new", legacy: false }], principal: "alice" });
  await fresh;
  await settle();
  resolvePair(calls, 0, { projects: [{ project_id: "old", legacy: false }], principal: "alice" });
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "new", legacy: false }]);
});

test("another account's Projects never show for this one", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  resolvePair(calls, 0, { projects: [{ project_id: "hers", legacy: false }], principal: "alice" });
  await settle();
  list.request("bob");
  assert.deepEqual(
    shown(),
    { principal: null, projects: [], orgProjects: [], legacyProjects: [], status: "loading" },
    "cleared at once",
  );
  list.reset();
  resolvePair(calls, 2, { projects: [{ project_id: "his", legacy: false }], principal: "bob" });
  await settle();
  assert.equal(shown().status, "idle", "a reply after sign-out shows nothing");
  assert.equal(list.state.name, "idle");
});

test("a failed refresh keeps what was listed; a failed first request can be retried", async () => {
  const { list, calls, shown } = harness();
  const first = list.request("alice");
  rejectPair(calls, 0, new TypeError("Failed to fetch"));
  await assert.rejects(first, TypeError);
  await settle();
  assert.equal(list.state.name, "failed");
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [],
    orgProjects: [],
    legacyProjects: [],
    status: "failed",
  });
  list.request("alice");
  assert.equal(shown().status, "loading", "the retry is");
  resolvePair(calls, 2, { projects: [{ project_id: "p1", legacy: false }], principal: "alice" });
  await settle();
  const again = list.request("alice");
  calls[4].reject(new TypeError("Failed to fetch"));
  calls[5].resolve({ projects: [], principal: "alice" });
  await assert.rejects(again, TypeError);
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "p1", legacy: false }]);
  assert.equal(list.state.name, "ready");
  await assert.rejects(list.request(null), /Sign in/);
});

test("an answer for another account never shows as this one's Projects", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  // Another window signed in as Bob, and the cookie followed.
  resolvePair(calls, 0, { projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [],
    orgProjects: [],
    legacyProjects: [],
    status: "failed",
  });
  assert.equal(list.state.name, "failed");
  // An answer that names no account (an older API) shows, as the library
  // listing shows one; it isn't kept past the next request.
  list.request("alice");
  resolvePair(calls, 2, { projects: [{ project_id: "anon" }] }, { projects: [] });
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [{ project_id: "anon", legacy: false }],
    orgProjects: [{ project_id: "anon", legacy: false }],
    legacyProjects: [],
    status: "ready",
  });
  list.request("alice");
  resolvePair(calls, 4, { projects: [{ project_id: "hers", legacy: false }], principal: "alice" });
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [{ project_id: "hers", legacy: false }],
    orgProjects: [{ project_id: "hers", legacy: false }],
    legacyProjects: [],
    status: "ready",
  });
  // A failed refresh drops Projects only an unverified answer listed.
  list.request("alice");
  resolvePair(calls, 6, { projects: [{ project_id: "anon" }] }, { projects: [] });
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "anon", legacy: false }]);
  const failedRefresh = list.request("alice");
  rejectPair(calls, 8, new TypeError("Failed to fetch"));
  await assert.rejects(failedRefresh, TypeError);
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [],
    orgProjects: [],
    legacyProjects: [],
    status: "failed",
  });
  list.request("alice");
  resolvePair(calls, 10, { projects: [{ project_id: "hers", legacy: false }], principal: "alice" });
  await settle();
  // A refresh answered for Bob keeps what Alice was shown.
  list.request("alice");
  resolvePair(
    calls,
    12,
    { projects: [], principal: "alice" },
    { projects: [{ project_id: "his", legacy: true }], principal: "bob" },
  );
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "hers", legacy: false }]);
});

test("an answer for another account asks the shell who is signed in, once per request", async () => {
  const { list, calls, others } = harness();
  list.request("alice");
  resolvePair(calls, 0, { projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.equal(others.length, 1, "the shell rechecks the session");
  // A superseded request answered for Bob says nothing: the current one
  // decides.
  list.request("alice");
  list.request("alice", { fresh: true });
  resolvePair(calls, 2, { projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 1);
  resolvePair(calls, 4, { projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 2);
  // Nor does a reply that lands after the account's Projects were reset.
  list.request("alice");
  list.reset();
  resolvePair(calls, 6, { projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 2);
  // This account's answers, and ones that name no account, never ask.
  list.request("alice");
  resolvePair(calls, 8, { projects: [], principal: "alice" });
  await settle();
  list.request("alice");
  resolvePair(calls, 10, { projects: [] }, { projects: [] });
  await settle();
  assert.equal(others.length, 2);
});

test("retitle patches a remembered Project in place across org, legacy and combined lists", async () => {
  const { list, calls, shown } = harness();
  // Before any answer has landed, retitle is a no-op.
  assert.equal(list.retitle("prj_1", "Renamed"), false);
  assert.equal(shown().status, "idle");

  list.request("alice");
  resolvePair(
    calls,
    0,
    { projects: [{ project_id: "prj_1", title: "Launch", legacy: false }], principal: "alice" },
    { projects: [{ project_id: "prj_2", title: "Notes", legacy: true }], principal: "alice" },
  );
  await settle();

  assert.equal(list.retitle("prj_1", "Launch v2"), true);
  assert.equal(list.retitle("prj_2", "Notes v2"), true);
  assert.deepEqual(shown().orgProjects, [
    { project_id: "prj_1", title: "Launch v2", legacy: false },
  ]);
  assert.deepEqual(shown().legacyProjects, [
    { project_id: "prj_2", title: "Notes v2", legacy: true },
  ]);
  assert.deepEqual(shown().projects, [
    { project_id: "prj_1", title: "Launch v2", legacy: false },
    { project_id: "prj_2", title: "Notes v2", legacy: true },
  ]);

  const same = shown();
  assert.equal(list.retitle("prj_1", "Launch v2"), false);
  assert.equal(list.retitle("prj_unknown", "Other"), false);
  assert.equal(shown(), same, "no-op retitle keeps the same snapshot reference");
});
