// The comment-author profile lookup as a pure machine, then its driver against
// a scripted request and a virtual clock. The gateway can answer a batch
// partially (`profilesPending`): a slow identity provider must not make the
// answer final, and a lookup must neither stop early nor retry forever.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_PROFILE_RETRIES,
  PROFILE_BATCH_SIZE,
  batchCount,
  profileLookupMachine as machine,
  retryDelay,
} from "./profile-lookup-machine.ts";
import { VirtualTimeScheduler } from "rxjs";
import { runProfileLookup } from "./profile-lookup.ts";

const step = (state, event) => machine.step(state, event);
const loading = (batch = 0, tries = 0) => ({ name: "loading", batch, batches: 3, tries });
const effects = (result) => result.effects.map((effect) => effect.type);

test("batchCount covers the longer of the person, agent and actor lists", () => {
  assert.equal(batchCount({ principals: 0, agents: 0, actors: 0 }), 0);
  assert.equal(batchCount({ principals: 1, agents: 0, actors: 0 }), 1);
  assert.equal(batchCount({ principals: 50, agents: 0, actors: 51 }), 2);
  assert.equal(batchCount({ principals: 0, agents: 101, actors: 3 }), 3);
  assert.equal(PROFILE_BATCH_SIZE, 50);
});

test("start loads the first batch, or finishes at once with nothing to ask", () => {
  const started = step(machine.initial, { type: "start", batches: 3 });
  assert.deepEqual(started.state, loading(0, 0));
  assert.deepEqual(started.effects, [{ type: "request", batch: 0 }]);
  const empty = step(machine.initial, { type: "start", batches: 0 });
  assert.equal(empty.state.name, "done");
  assert.deepEqual(empty.effects, []);
});

test("a complete answer moves to the next batch, and the last one finishes", () => {
  const next = step(loading(0), { type: "answered", pending: false });
  assert.deepEqual(next.state, loading(1, 0));
  assert.deepEqual(next.effects, [{ type: "request", batch: 1 }]);
  const last = step(loading(2, 4), { type: "answered", pending: false });
  assert.equal(last.state.name, "done");
});

test("a partial answer waits and asks the same batch again, not the next", () => {
  const partial = step(loading(1, 0), { type: "answered", pending: true, retryAfterMs: 1500 });
  assert.deepEqual(partial.state, { name: "waiting", batch: 1, batches: 3, tries: 1 });
  assert.deepEqual(partial.effects, [{ type: "wait", ms: retryDelay(1, 1500) }]);
  const again = step(partial.state, { type: "timer" });
  assert.deepEqual(again.state, loading(1, 1));
  assert.deepEqual(again.effects, [{ type: "request", batch: 1 }]);
});

test("retries are bounded: a batch out of tries is left incomplete and the rest still run", () => {
  const last = step(loading(0, MAX_PROFILE_RETRIES), {
    type: "answered",
    pending: true,
    retryAfterMs: 1500,
  });
  // It moves on rather than spinning, remembering that batch 0 is unfinished.
  assert.deepEqual(last.state, { ...loading(1, 0), incomplete: [0] });
  assert.deepEqual(last.effects, [{ type: "request", batch: 1 }]);
  // The remaining batches are still handled, and a clean one adds nothing.
  const clean = step(last.state, { type: "answered", pending: false });
  assert.deepEqual(clean.state, { ...loading(2, 0), incomplete: [0] });
  // When the final batch ends, the lookup is exhausted, not done.
  const finish = step(clean.state, { type: "answered", pending: false });
  assert.deepEqual(finish.state, { name: "exhausted", batches: 3, incomplete: [0] });
  assert.deepEqual(finish.effects, []);
});

test("an incomplete batch that is the last one exhausts the lookup", () => {
  const exhausted = step(loading(2, MAX_PROFILE_RETRIES), {
    type: "answered",
    pending: true,
    retryAfterMs: 1500,
  });
  assert.deepEqual(exhausted.state, { name: "exhausted", batches: 3, incomplete: [2] });
});

test("resume asks only the incomplete batches again, with fresh tries, once", () => {
  const exhausted = { name: "exhausted", batches: 5, incomplete: [1, 3] };
  const resumed = step(exhausted, { type: "resume" });
  assert.deepEqual(resumed.state, {
    name: "loading",
    batch: 1,
    batches: 5,
    tries: 0,
    queue: [3],
    incomplete: [],
  });
  assert.deepEqual(resumed.effects, [{ type: "request", batch: 1 }]);
  // The next incomplete batch follows; then the lookup is done if all answered.
  const next = step(resumed.state, { type: "answered", pending: false });
  assert.deepEqual(next.state, {
    name: "loading",
    batch: 3,
    batches: 5,
    tries: 0,
    queue: [],
    incomplete: [],
  });
  assert.equal(step(next.state, { type: "answered", pending: false }).state.name, "done");
  // A resume while a request or a retry is already under way changes nothing.
  for (const busy of [loading(0, 0), { name: "waiting", batch: 0, batches: 1, tries: 1 }]) {
    const ignored = step(busy, { type: "resume" });
    assert.deepEqual(ignored.state, busy);
    assert.deepEqual(ignored.effects, []);
  }
  for (const final of [{ name: "done" }, { name: "stopped" }])
    assert.deepEqual(step(final, { type: "resume" }).effects, []);
});

test("a resumed lookup that is still incomplete exhausts again, without looping", () => {
  const resumed = step(
    { name: "exhausted", batches: 2, incomplete: [1] },
    { type: "resume" },
  ).state;
  const again = step(
    { ...resumed, tries: MAX_PROFILE_RETRIES },
    { type: "answered", pending: true },
  );
  assert.deepEqual(again.state, { name: "exhausted", batches: 2, incomplete: [1] });
  assert.deepEqual(again.effects, []);
});

test("a transient failure waits and retries within the same bound; others stop", () => {
  const transient = step(loading(0, 0), { type: "failed", transient: true });
  assert.equal(transient.state.name, "waiting");
  assert.deepEqual(effects(transient), ["wait"]);
  const exhausted = step(loading(0, MAX_PROFILE_RETRIES), { type: "failed", transient: true });
  assert.deepEqual(exhausted.state, { name: "exhausted", batches: 3, incomplete: [0, 1, 2] });
  const refused = step(loading(0, 0), { type: "failed", transient: false });
  assert.equal(refused.state.name, "failed");
  assert.deepEqual(refused.effects, []);
});

test("retryDelay honours the server's hint, backs off, and stays bounded", () => {
  assert.equal(retryDelay(1, 1500), 1500);
  assert.ok(retryDelay(3, 1500) > retryDelay(1, 1500));
  assert.ok(retryDelay(50, 1500) <= 30_000);
  assert.ok(retryDelay(1, undefined) > 0);
  assert.ok(retryDelay(1, -5) > 0);
});

test("stale timers and answers are ignored in the wrong state", () => {
  for (const event of [
    { type: "timer" },
    { type: "answered", pending: false },
    { type: "failed", transient: true },
  ]) {
    for (const state of [machine.initial, { name: "done" }, { name: "failed" }]) {
      const result = step(state, event);
      assert.equal(result.rejected !== undefined || result.state.name === state.name, true);
      assert.deepEqual(result.effects, []);
    }
  }
  const waiting = { name: "waiting", batch: 0, batches: 1, tries: 1 };
  assert.deepEqual(step(waiting, { type: "answered", pending: false }).effects, []);
});

test("stop ends every state and never requests again", () => {
  for (const state of [
    machine.initial,
    loading(),
    { name: "waiting", batch: 0, batches: 1, tries: 1 },
  ]) {
    const stopped = step(state, { type: "stop" });
    assert.equal(stopped.state.name, "stopped");
    assert.ok(!effects(stopped).includes("request"));
  }
});

// --- the driver, on a virtual clock

/** Advance `scheduler` by `ms`, running what falls due, then let promises settle. */
async function advance(scheduler, ms) {
  scheduler.schedule(() => {}, ms);
  scheduler.maxFrames = scheduler.frame + ms;
  scheduler.flush();
  await settle();
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

const lists = (people, agents = 0, actors = 0) => ({
  principals: Array.from({ length: people }, (_, i) => `user:t:p${i}`),
  agents: Array.from({ length: agents }, (_, i) => ({ principal: "user:t:o", agent: `a${i}` })),
  actors: Array.from({ length: actors }, (_, i) => ({ principal: "user:t:o", actor: `x${i}` })),
});

/** A fake window: listeners for `online` and `focus` the test fires by hand. */
function fakeWindow() {
  const listeners = new Map();
  return {
    addEventListener: (type, fn) =>
      listeners.set(type, new Set([...(listeners.get(type) ?? []), fn])),
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    count: (type) => listeners.get(type)?.size ?? 0,
    fire: (type) => [...(listeners.get(type) ?? [])].forEach((fn) => fn()),
  };
}

function harness(targets, answers, { events = fakeWindow() } = {}) {
  const scheduler = new VirtualTimeScheduler();
  const asked = [];
  const merged = [];
  let n = 0;
  const failures = { count: 0 };
  const run = runProfileLookup({
    targets,
    scheduler,
    onFailed: () => failures.count++,
    events,
    request: async (body) => {
      asked.push(body);
      const answer = answers[Math.min(n++, answers.length - 1)];
      const value = typeof answer === "function" ? answer(body, n) : answer;
      if (value instanceof Error) throw value;
      return value;
    },
    onAnswer: (response) => merged.push(response),
  });
  return {
    scheduler,
    events,
    asked,
    merged,
    run,
    get failures() {
      return failures.count;
    },
  };
}
const partial = { profilesPending: { retryAfterMs: 100 } };
const OFFLINE = new TypeError("Failed to fetch");

test("both subject kinds are sent in every batch, 50 apiece, until all are asked", async () => {
  const h = harness(lists(120, 0, 120), [{ profiles: {} }]);
  await settle();
  await h.run.done;
  assert.equal(h.asked.length, 3);
  assert.deepEqual(
    h.asked.map((b) => [b.principals.length, (b.actors ?? []).length]),
    [
      [50, 50],
      [50, 50],
      [20, 20],
    ],
  );
});

test("a partial answer is merged at once, then the batch is asked again after the delay", async () => {
  const h = harness(lists(2, 0, 2), [
    { profiles: { "person:user:t:p0": { name: "Ada", picture: null } }, ...partial },
    { profiles: { "person:user:t:p1": { name: "Bob", picture: null } } },
  ]);
  await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.merged.length, 1, "what arrived shows without waiting for the rest");
  await advance(h.scheduler, 99);
  assert.equal(h.asked.length, 1, "not before the delay");
  await advance(h.scheduler, 1);
  assert.equal(h.asked.length, 2);
  assert.deepEqual(h.asked[1], h.asked[0], "the same batch, not the next one");
  await h.run.done;
  assert.equal(h.merged.length, 2);
  assert.equal(h.run.state().name, "done");
});

test("retries are bounded and back off; exhaustion is resumable, not final", async () => {
  const h = harness(lists(1), [partial]);
  await settle();
  // The retry fires exactly at each wait: find it by stepping 10 ms at a time.
  const gaps = [];
  let last = 0;
  let seen = h.asked.length;
  for (let t = 10; t <= 600_000 && h.run.state().name !== "exhausted"; t += 10) {
    await advance(h.scheduler, 10);
    if (h.asked.length !== seen) {
      gaps.push(t - last);
      last = t;
      seen = h.asked.length;
    }
  }
  assert.equal(h.run.state().name, "exhausted");
  assert.equal(h.asked.length, MAX_PROFILE_RETRIES + 1);
  assert.deepEqual(gaps, [100, 200, 400, 800], "the server's hint, doubled each time");
  await advance(h.scheduler, 10 * 60_000);
  assert.equal(h.asked.length, MAX_PROFILE_RETRIES + 1, "no further requests on its own");
});

test("exhaustion arms focus and online, and either resumes only the unfinished batches", async () => {
  // Batch 0 never completes; batch 1 completes at once.
  const h = harness(lists(60), [
    (body) => (body.principals[0] === "user:t:p0" ? partial : { profiles: {} }),
  ]);
  for (let i = 0; i < 40 && h.run.state().name !== "exhausted"; i++)
    await advance(h.scheduler, 30_000);
  assert.equal(h.run.state().name, "exhausted");
  const askedBefore = h.asked.length;
  assert.equal(
    h.asked.filter((b) => b.principals[0] === "user:t:p50").length,
    1,
    "batch 1 asked once",
  );
  assert.equal(h.events.count("focus"), 1);
  assert.equal(h.events.count("online"), 1);
  // Nothing continuous: time passing asks nothing.
  await advance(h.scheduler, 10 * 60_000);
  assert.equal(h.asked.length, askedBefore);
  // Focus resumes batch 0 only.
  h.events.fire("focus");
  await settle();
  assert.equal(h.asked.length, askedBefore + 1);
  assert.equal(h.asked.at(-1).principals[0], "user:t:p0");
  assert.equal(h.events.count("focus"), 0, "listeners are released while it runs");
  // A burst of events while it runs does not stack requests.
  h.events.fire("online");
  h.events.fire("focus");
  await settle();
  assert.equal(h.asked.length, askedBefore + 1);
});

test("a long outage gives up per batch, then focus restarts from the first unanswered batch", async () => {
  const answers = [OFFLINE];
  const h = harness(lists(60), answers);
  for (let i = 0; i < 40 && h.run.state().name !== "exhausted"; i++)
    await advance(h.scheduler, 30_000);
  assert.equal(h.run.state().name, "exhausted");
  assert.equal(h.asked.length, MAX_PROFILE_RETRIES + 1);
  // The network is back: focus asks both batches, in order, and finishes.
  answers[0] = { profiles: {} };
  h.events.fire("focus");
  await settle();
  await h.run.done;
  assert.equal(h.run.state().name, "done");
  assert.deepEqual(
    h.asked.slice(MAX_PROFILE_RETRIES + 1).map((b) => b.principals[0]),
    ["user:t:p0", "user:t:p50"],
  );
});

test("a refusal is final: no retry and no listeners", async () => {
  const h = harness(lists(1), [Object.assign(new Error("no"), { status: 403 })]);
  await settle();
  await h.run.done;
  assert.equal(h.run.state().name, "failed");
  assert.equal(h.failures, 1, "the caller is told once");
  await advance(h.scheduler, 10 * 60_000);
  h.events.fire("focus");
  await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.events.count("focus"), 0);
});

test("stopping cancels the timer, aborts the request, drops listeners and merges nothing more", async () => {
  const h = harness(lists(1), [partial]);
  await settle();
  h.run.stop();
  await advance(h.scheduler, 10 * 60_000);
  assert.equal(h.asked.length, 1, "the pending retry never fires");

  const exhausted = harness(lists(1), [partial]);
  for (let i = 0; i < 40 && exhausted.run.state().name !== "exhausted"; i++)
    await advance(exhausted.scheduler, 30_000);
  assert.equal(exhausted.events.count("focus"), 1);
  exhausted.run.stop();
  assert.equal(exhausted.events.count("focus"), 0);
  assert.equal(exhausted.events.count("online"), 0);
  exhausted.events.fire("focus");
  await settle();
  assert.equal(exhausted.asked.length, MAX_PROFILE_RETRIES + 1);

  // An answer that lands after stop is not merged, and its request is aborted.
  let release;
  let aborted = false;
  const merged = [];
  const run = runProfileLookup({
    targets: lists(1),
    scheduler: new VirtualTimeScheduler(),
    events: fakeWindow(),
    request: (_body, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => (aborted = true));
        release = () => resolve({ profiles: { "person:user:t:p0": { name: "A", picture: null } } });
      }),
    onAnswer: (r) => merged.push(r),
  });
  await settle();
  run.stop();
  release();
  await settle();
  assert.equal(aborted, true);
  assert.deepEqual(merged, []);
});
