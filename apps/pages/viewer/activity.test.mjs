import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  activitySnapshot,
  activityIdentity,
  presenceLabel,
  progressPassages,
  pageActivity,
} from "./activity.mjs";
import { createProgressTargets } from "../model/presence.mjs";
import { blockAddress } from "../model/addresses.mjs";
import { textPath } from "../model/richtext.mjs";
import { richFromSource } from "../model/richtext-test-support.mjs";

const message = () => ({
  kind: "page-activity",
  epoch: "host-epoch",
  revision: 1,
  observed_at: "2026-10-28T00:00:00Z",
  progress: [
    {
      progress_id: "agent-one",
      principal: "account",
      displayName: "Kyle Kelley",
      driver: "Agent",
      actor: { id: "agent-one" },
      message: "Checking the introduction",
      targets: [],
      expires_at: "2026-10-28T00:01:00Z",
      lease_token: "must-not-leak",
    },
  ],
});

test("activity uses server-relative expiry and keeps only presentation fields", () => {
  const snapshot = activitySnapshot(message(), 500);
  assert.equal(snapshot.progress.get("agent-one").until, 60500);
  assert.equal(JSON.stringify([...snapshot.progress]).includes("must-not-leak"), false);
  const expired = message();
  expired.observed_at = "2026-10-28T00:02:00Z";
  assert.equal(activitySnapshot(expired).progress.size, 0);
  for (const mutate of [
    (m) => {
      m.revision = -1;
    },
    (m) => {
      m.observed_at = "no date";
    },
    (m) => {
      m.progress[0].expires_at = "2026-10-28T00:02:00Z";
    },
    (m) => {
      m.progress.push({ ...m.progress[0] });
    },
    (m) => {
      m.progress[0].targets = [{ block_id: "b", quote: "passage", target: {} }];
    },
  ]) {
    const invalid = message();
    mutate(invalid);
    assert.equal(activitySnapshot(invalid), null);
  }
});

test("an agent is a participant with a verified actor; the driver label never decides it", () => {
  // A verified actor makes an agent, shown with the person it acts for. Until
  // names are resolved from the identity provider it is "Agent" and the start
  // of its id.
  const acting = activityIdentity({
    displayName: "Kyle Kelley",
    driver: "Agent",
    actor: { id: "019e2a77-agent" },
  });
  assert.equal(acting.delegated, true);
  assert.equal(acting.agentName, "Agent 019e2a");
  assert.equal(acting.label, "Agent 019e2a on behalf of Kyle Kelley");
  // An already-parsed actor id (a participant) reads the same.
  assert.equal(
    activityIdentity({ displayName: "Kyle Kelley", actor: "019e2a77-agent" }).label,
    acting.label,
  );
  // No label makes an agent without an actor, and no label hides one.
  for (const driver of [
    "ChatGPT",
    "Kilo",
    "Mobile",
    "Agent",
    "API",
    "Browser",
    " browser ",
    undefined,
  ]) {
    const person = activityIdentity({ displayName: "Kyle Kelley", driver });
    assert.equal(person.delegated, false, String(driver));
    assert.equal(person.label, "Kyle Kelley", String(driver));
    assert.equal(
      activityIdentity({ displayName: "Kyle Kelley", driver, actor: { id: "a" } }).delegated,
      true,
      String(driver),
    );
  }
  // A malformed actor is no actor: it is never read as a label.
  for (const actor of [{}, { id: "" }, { id: 7 }, "", null, { id: "x".repeat(300) }])
    assert.equal(activityIdentity({ displayName: "Kyle", actor }).delegated, false);
  assert.equal(activityIdentity({}).label, "Collaborator");
});

test("a person is presented by name; an agent by itself and the person it acts for", () => {
  assert.equal(presenceLabel({ displayName: "Kyle Kelley", driver: "Browser" }), "Kyle Kelley");
  assert.equal(presenceLabel({ displayName: "Kyle Kelley", driver: "Mobile" }), "Kyle Kelley");
  assert.equal(presenceLabel({ displayName: "Kyle Kelley" }), "Kyle Kelley");
  assert.equal(
    presenceLabel({ displayName: "Kyle Kelley", driver: "Agent", actor: { id: "019e2a77" } }),
    "Agent 019e2a · Kyle Kelley",
  );
  assert.equal(presenceLabel({ driver: "Browser" }), "Collaborator");
});

test("a closed activity count does not read or project the document", () => {
  const item = { ...message().progress[0], until: 2000 };
  const session = {
    agentProgress: new Map([[item.progress_id, item]]),
    peers: new Map([["peer", { at: 1000, displayName: "Kyle", value: {} }]]),
    get doc() {
      throw Error("Document projection must stay lazy");
    },
  };
  const activity = pageActivity(session, 1000, { resolveSelections: false });
  assert.equal(activity.progress.length + activity.peers.length, 2);
  assert.equal(activity.peers[0].displayName, "Kyle");
  assert.equal(Object.hasOwn(activity.peers[0], "selection"), false);
  assert.throws(() => pageActivity(session, 1000), /projection must stay lazy/);
});

test("progress ranges follow edits, detach on deletion, and never mutate the document", () => {
  let doc = A.from({ blocks: { first: { markdown: "Hello **world**." } } });
  doc = A.change(doc, (d) => richFromSource(d, "first"));
  const targets = createProgressTargets(
    doc,
    [{ node_id: blockAddress(doc, "first"), match_text: "world" }],
    A.getHeads(doc),
  );
  const progress = { ...message().progress[0], targets, until: 2000 };
  const session = {
    doc,
    agentProgress: new Map([[progress.progress_id, progress]]),
    peers: new Map(),
  };
  const before = A.getHeads(doc);
  assert.equal(progressPassages(session, 1000)[0].quote, "world");
  assert.deepEqual(A.getHeads(doc), before);
  session.doc = A.change(session.doc, (d) => A.splice(d, textPath("first"), 0, 0, "Prefix "));
  const passage = progressPassages(session, 1000)[0];
  assert.ok(passage.start_utf16 > 6);
  assert.equal(pageActivity(session, 2001).progress.length, 0);
  assert.equal(progressPassages(session, 2001).length, 0);
  session.doc = A.change(session.doc, (d) =>
    A.splice(d, textPath("first"), passage.start_utf16, 5, ""),
  );
  assert.equal(progressPassages(session, 1000).length, 0);
});

test("agent presence entries are validated one at a time", async () => {
  const { activitySnapshot } = await import("./activity.mjs");
  const observed = "2026-10-31T00:00:00.000Z";
  const good = {
    agent_id: "a1",
    principal: "user:kyle",
    displayName: "Kyle",
    driver: "Agent",
    actor: { id: "agent-a" },
    state: "active",
    seq: 1,
    targets: [{ kind: "block", block_id: "b1" }, { kind: "mystery" }],
    updated_at: observed,
    expires_at: "2026-10-31T00:00:15.000Z",
  };
  const snapshot = activitySnapshot(
    {
      kind: "page-activity",
      epoch: "e",
      revision: 1,
      observed_at: observed,
      progress: [],
      agents: [
        good,
        { ...good, agent_id: "bad", state: "typing" },
        { ...good, agent_id: "late", expires_at: "2026-10-31T00:05:00.000Z" },
      ],
    },
    5000,
  );
  assert.deepEqual([...snapshot.agents.keys()], ["a1"]);
  assert.deepEqual(snapshot.agents.get("a1").targets, [{ kind: "block", block_id: "b1" }]);
  assert.equal(snapshot.agents.get("a1").until, 5000 + 15_000);
  // A host that publishes no idle_at fades nothing on this clock.
  assert.equal(snapshot.agents.get("a1").fadesAt, null);
  // An older host sends no agents at all.
  const older = activitySnapshot({
    kind: "page-activity",
    epoch: "e",
    revision: 1,
    observed_at: observed,
    progress: [],
  });
  assert.equal(older.agents.size, 0);
});

test("a caret and a progress lease from one agent session are one participant", async () => {
  const { agentParticipants } = await import("./activity.mjs");
  const who = { principal: "user:kyle", displayName: "Kyle", driver: "Agent", actor: "agent-a" };
  const caret = (id, extra) => [
    id,
    { ...who, agent_id: id, state: "active", until: 5000, ...extra },
  ];
  const lease = (id, extra) => [
    id,
    { ...who, progress_id: id, message: id, until: 4000, updated: 100, ...extra },
  ];
  const cases = [
    {
      name: "a caret joins its agent's leases, newest update first",
      presence: [caret("c1")],
      progress: [lease("old", { updated: 100 }), lease("new", { updated: 200 })],
      expect: [["agent-a", "c1", ["new", "old"]]],
    },
    {
      name: "a lease of another agent keeps apart",
      presence: [caret("c1")],
      progress: [lease("p", { actor: "agent-b" })],
      expect: [
        ["agent-a", "c1", []],
        ["agent-b", null, ["p"]],
      ],
    },
    {
      name: "two accounts running the same agent id stay separate",
      presence: [caret("c1"), caret("c2", { principal: "user:ana" })],
      progress: [lease("p", { principal: "user:ana" })],
      expect: [
        ["agent-a", "c1", []],
        ["agent-a", "c2", ["p"]],
      ],
    },
    {
      name: "expired leases drop out",
      presence: [caret("c1")],
      progress: [lease("gone", { until: 500 })],
      expect: [["agent-a", "c1", []]],
    },
  ];
  for (const item of cases) {
    const participants = agentParticipants(
      { agentPresence: new Map(item.presence), agentProgress: new Map(item.progress) },
      1000,
    );
    assert.deepEqual(
      participants.map((p) => [
        p.actor,
        p.presence?.agent_id ?? null,
        p.progress.map((x) => x.message),
      ]),
      item.expect,
      item.name,
    );
  }
  // A participant stays until both its caret and its last lease expire.
  for (const [caretUntil, leaseUntil] of [
    [2000, 3000],
    [3000, 2000],
  ]) {
    const session = {
      agentPresence: new Map([caret("c1", { until: caretUntil })]),
      agentProgress: new Map([lease("p", { until: leaseUntil })]),
    };
    assert.equal(agentParticipants(session, 1999).length, 1);
    assert.equal(agentParticipants(session, Math.min(caretUntil, leaseUntil)).length, 1);
    assert.equal(agentParticipants(session, Math.max(caretUntil, leaseUntil)).length, 0);
  }
  const counted = pageActivity(
    {
      agentPresence: new Map(cases[0].presence),
      agentProgress: new Map(cases[0].progress),
      peers: new Map(),
    },
    1000,
    { resolveSelections: false },
  );
  assert.equal(counted.agents.length, 1);
});

test("the newest progress is the latest accepted update, even with equal expiries", () => {
  const raw = message();
  const base = raw.progress[0];
  // Both reports landed in the credential's last minute, so they share an expiry.
  raw.progress = [
    { ...base, progress_id: "earlier", message: "Earlier", updated_at: "2026-10-28T00:00:01.000Z" },
    { ...base, progress_id: "later", message: "Later", updated_at: "2026-10-28T00:00:09.000Z" },
  ];
  raw.observed_at = "2026-10-28T00:00:10.000Z";
  raw.progress.forEach((item) => (item.expires_at = "2026-10-28T00:00:40.000Z"));
  const snapshot = activitySnapshot(raw, 50_000);
  const earlier = snapshot.progress.get("earlier"),
    later = snapshot.progress.get("later");
  assert.equal(earlier.until, later.until);
  assert.equal(later.updated - earlier.updated, 8000);
  assert.equal(later.updated, 50_000 - 1000);
});

test("progress snapshots keep the verified agent and read no client label", () => {
  const raw = message();
  raw.progress[0].agent = "release agent";
  const snapshot = activitySnapshot(raw, 1000);
  const [lease] = [...snapshot.progress.values()];
  assert.equal(lease.actor, "agent-one");
  assert.equal(Object.hasOwn(lease, "agent"), false, "a client label is not kept");
  const person = message();
  delete person.progress[0].actor;
  assert.equal([...activitySnapshot(person, 1000).progress.values()][0].actor, null);
  const malformed = message();
  malformed.progress[0].actor = { id: 7 };
  assert.equal([...activitySnapshot(malformed, 1000).progress.values()][0].actor, null);
});

test("a caret and a lease merge only within one MCP session", async () => {
  const { agentParticipants } = await import("./activity.mjs");
  const who = { principal: "user:kyle", displayName: "Kyle", driver: "Agent", actor: "agent-a" };
  const session = {
    agentPresence: new Map([
      ["c1", { ...who, session: "aaaaaaaaaaaaaaaa", agent_id: "c1", state: "active", until: 5000 }],
      ["c2", { ...who, session: "bbbbbbbbbbbbbbbb", agent_id: "c2", state: "active", until: 5000 }],
    ]),
    agentProgress: new Map([
      [
        "p1",
        {
          ...who,
          session: "bbbbbbbbbbbbbbbb",
          progress_id: "p1",
          message: "B",
          until: 4000,
          updated: 1,
        },
      ],
    ]),
  };
  assert.deepEqual(
    agentParticipants(session, 1000).map((p) => [
      p.presence?.agent_id,
      p.progress.map((x) => x.message),
    ]),
    [
      ["c1", []],
      ["c2", ["B"]],
    ],
  );
});

test("a caret fades and expires on the viewer's clock from the times the host published", async () => {
  const { activitySnapshot, agentStateAt, agentParticipants } = await import("./activity.mjs");
  const observed = "2026-10-31T00:00:00.000Z";
  const snapshot = activitySnapshot(
    {
      kind: "page-activity",
      epoch: "e",
      revision: 1,
      observed_at: observed,
      progress: [],
      agents: [
        {
          agent_id: "a1",
          principal: "user:kyle",
          displayName: "Kyle",
          driver: "Agent",
          actor: { id: "agent-a" },
          state: "active",
          seq: 1,
          targets: [{ kind: "block", block_id: "b1" }],
          updated_at: observed,
          idle_at: "2026-10-31T00:00:15.000Z",
          expires_at: "2026-10-31T00:01:00.000Z",
        },
        {
          agent_id: "r1",
          principal: "user:kyle",
          displayName: "Kyle",
          driver: "Agent",
          actor: { id: "agent-r" },
          state: "reading",
          seq: 1,
          targets: [{ kind: "block", block_id: "b1" }],
          updated_at: observed,
          idle_at: null,
          expires_at: "2026-10-31T00:00:10.000Z",
        },
      ],
    },
    5000,
  );
  const caret = snapshot.agents.get("a1");
  assert.equal(caret.fadesAt, 5000 + 15_000);
  assert.equal(caret.until, 5000 + 60_000);
  assert.equal(agentStateAt(caret, 5000 + 14_999), "active");
  assert.equal(agentStateAt(caret, 5000 + 15_000), "idle");
  const reading = snapshot.agents.get("r1");
  assert.equal(reading.fadesAt, null);
  assert.equal(agentStateAt(reading, 5000 + 9_999), "reading");
  // Participants carry the state at the time asked for, and drop expired entries.
  const session = { agentPresence: snapshot.agents, agentProgress: new Map() };
  const stateOf = (now) =>
    Object.fromEntries(
      agentParticipants(session, now).map((p) => [p.presence.agent_id, p.presence.state]),
    );
  assert.deepEqual(stateOf(5000 + 9_999), { a1: "active", r1: "reading" });
  assert.deepEqual(stateOf(5000 + 15_000), { a1: "idle" });
  assert.deepEqual(stateOf(5000 + 60_000), {});
});
