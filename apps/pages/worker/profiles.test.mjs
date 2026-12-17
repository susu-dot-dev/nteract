import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  MAX_CACHED_PROFILES,
  MAX_CONCURRENT_FETCHES,
  MAX_SUBJECTS_PER_CALL,
  PROFILE_FETCH_BATCH,
  STALE_FACTOR,
  profileCacheStep,
  resetProfileCache,
  resolveProfiles,
  resolveProfilesDetailed,
  subjectKey,
} from "./profiles.ts";

beforeEach(() => resetProfileCache());

const TTL = 1000;
const ada = { kind: "person", principal: "user:t:ada" };
const bot = { kind: "agent", principal: "user:t:ada", actorId: "agent-1" };
const org = { kind: "organization", id: "org-1", via: "user:t:ada" };
const profile = (name) => ({ name, picture: null });

/** A source whose answers the test releases by hand, on a clock it owns. */
function scripted({ ttlMs = TTL } = {}) {
  const calls = [];
  const clock = { t: 0 };
  const source = {
    ttlMs,
    fetch(subjects) {
      return new Promise((resolve, reject) => {
        calls.push({
          subjects,
          resolve: (answers) => resolve(new Map(Object.entries(answers).map(([k, v]) => [k, v]))),
          reject,
        });
      });
    },
  };
  return { source, calls, clock, now: () => clock.t };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("subjectKey names a subject, never its via", () => {
  assert.equal(subjectKey(ada), "person:user:t:ada");
  assert.equal(subjectKey(bot), "agent:user:t:ada:agent-1");
  assert.equal(subjectKey(org), "org:org-1");
  assert.equal(subjectKey({ ...org, via: "user:t:other" }), "org:org-1");
});

// --- the pure machine, every transition

const value = { profile: profile("Ada") };

test("need on missing starts a fetch", () => {
  assert.deepEqual(profileCacheStep({ state: "missing" }, { type: "need", now: 5, ttlMs: TTL }), {
    entry: { state: "loading" },
    effect: "fetch",
  });
});

test("need on fresh serves without fetching, up to the ttl", () => {
  const entry = { state: "fresh", value, fetchedAt: 0 };
  const step = profileCacheStep(entry, {
    type: "need",
    now: TTL - 1,
    ttlMs: TTL,
  });
  assert.equal(step.effect, "none");
  assert.deepEqual(step.serve, value);
  assert.equal(step.entry.state, "fresh");
});

test("need at the ttl serves the stale value and refreshes", () => {
  const entry = { state: "fresh", value, fetchedAt: 0 };
  const step = profileCacheStep(entry, { type: "need", now: TTL, ttlMs: TTL });
  assert.equal(step.effect, "refresh");
  assert.deepEqual(step.serve, value);
  assert.deepEqual(step.entry, {
    state: "loading",
    prior: { value, fetchedAt: 0 },
  });
  // A stale entry behaves the same.
  const stale = profileCacheStep(
    { state: "stale", value, fetchedAt: 0 },
    { type: "need", now: TTL * 5, ttlMs: TTL },
  );
  assert.equal(stale.effect, "refresh");
  assert.deepEqual(stale.serve, value);
});

test("need past the stale window treats the entry as missing", () => {
  const step = profileCacheStep(
    { state: "stale", value, fetchedAt: 0 },
    { type: "need", now: TTL * STALE_FACTOR, ttlMs: TTL },
  );
  assert.deepEqual(step, { entry: { state: "loading" }, effect: "fetch" });
});

test("need on loading never starts a second fetch", () => {
  const bare = profileCacheStep({ state: "loading" }, { type: "need", now: 1, ttlMs: TTL });
  assert.deepEqual(bare, {
    entry: { state: "loading" },
    effect: "none",
    serve: undefined,
  });
  const prior = { state: "loading", prior: { value, fetchedAt: 0 } };
  const served = profileCacheStep(prior, {
    type: "need",
    now: TTL * 2,
    ttlMs: TTL,
  });
  assert.equal(served.effect, "none");
  assert.deepEqual(served.serve, value);
  // A prior beyond the stale window is not served.
  const old = profileCacheStep(prior, {
    type: "need",
    now: TTL * STALE_FACTOR,
    ttlMs: TTL,
  });
  assert.equal(old.serve, undefined);
});

test("a clock that went backwards reads as fresh, not ancient", () => {
  const step = profileCacheStep(
    { state: "fresh", value, fetchedAt: 10_000 },
    { type: "need", now: 0, ttlMs: TTL },
  );
  assert.equal(step.effect, "none");
});

test("fetched makes the entry fresh, with a profile or as absent", () => {
  for (const answer of [value, { absent: true }]) {
    const step = profileCacheStep({ state: "loading" }, { type: "fetched", now: 7, value: answer });
    assert.deepEqual(step.entry, {
      state: "fresh",
      value: answer,
      fetchedAt: 7,
    });
    assert.equal(step.effect, "none");
  }
});

test("an unavailable profile is not cached as a deletion", () => {
  const step = profileCacheStep(
    { state: "loading" },
    { type: "fetched", now: 7, value: { unavailable: true } },
  );
  assert.deepEqual(step.entry, { state: "missing" });
  assert.equal(step.effect, "none");
});

test("fetched without an answer or failed falls back to what was known", () => {
  const loading = { state: "loading", prior: { value, fetchedAt: 3 } };
  for (const event of [{ type: "fetched", now: 9, value: undefined }, { type: "failed" }])
    assert.deepEqual(profileCacheStep(loading, event).entry, {
      state: "stale",
      value,
      fetchedAt: 3,
    });
  for (const event of [{ type: "fetched", now: 9, value: undefined }, { type: "failed" }])
    assert.deepEqual(profileCacheStep({ state: "loading" }, event).entry, {
      state: "missing",
    });
});

// --- the driver

test("no source, or no subjects, answers an empty map and asks nothing", async () => {
  const s = scripted();
  assert.equal((await resolveProfiles({}, [ada], { source: null })).size, 0);
  assert.equal((await resolveProfiles({}, [], { source: s.source })).size, 0);
  assert.equal((await resolveProfiles({}, [ada])).size, 0); // env names no directory
  assert.equal(s.calls.length, 0);
});

test("a fresh answer is served from the cache until the ttl", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada, bot, org], {
    source: s.source,
    now: s.now,
  });
  await tick();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.calls[0].subjects.map(subjectKey), [ada, bot, org].map(subjectKey));
  s.calls[0].resolve({
    [subjectKey(ada)]: profile("Ada"),
    [subjectKey(org)]: profile("Acme"),
  });
  const got = await first;
  assert.equal(got.get(subjectKey(ada)).name, "Ada");
  assert.equal(got.get(subjectKey(org)).name, "Acme");
  assert.equal(got.has(subjectKey(bot)), false); // omitted: not resolved

  s.clock.t = TTL - 1;
  const again = await resolveProfiles({}, [ada, org], {
    source: s.source,
    now: s.now,
  });
  assert.equal(again.get(subjectKey(ada)).name, "Ada");
  assert.equal(s.calls.length, 1);
});

test("duplicates collapse and one call reads at most the cap, in batches", async () => {
  const asked = [];
  const source = {
    ttlMs: TTL,
    async fetch(batch) {
      asked.push(batch);
      return new Map();
    },
  };
  const many = Array.from({ length: MAX_SUBJECTS_PER_CALL + 20 }, (_, i) => ({
    kind: "person",
    principal: `user:t:${i}`,
  }));
  await resolveProfiles({}, [ada, ada, ...many], { source, budgetMs: 1000 });
  const keys = asked.flat().map(subjectKey);
  assert.equal(keys.length, MAX_SUBJECTS_PER_CALL);
  assert.equal(new Set(keys).size, MAX_SUBJECTS_PER_CALL);
  assert.ok(asked.every((batch) => batch.length <= PROFILE_FETCH_BATCH));
});

test("concurrent callers share one fetch per subject", async () => {
  const s = scripted();
  const a = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  const b = resolveProfiles({}, [ada, org], { source: s.source, now: s.now });
  await tick();
  // ada is in flight for `a`; `b` fetches only org.
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.calls[1].subjects.map(subjectKey), [subjectKey(org)]);
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  s.calls[1].resolve({ [subjectKey(org)]: profile("Acme") });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.get(subjectKey(ada)).name, "Ada");
  // `b` waited on the other call's fetch rather than starting its own.
  assert.equal(rb.get(subjectKey(ada)).name, "Ada");
  assert.equal(rb.get(subjectKey(org)).name, "Acme");
});

test("a fetch past the budget is left out now and fills the cache for next time", async () => {
  const s = scripted();
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  const slow = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
    budgetMs: 10,
    ctx,
  });
  assert.equal(slow.size, 0);
  assert.ok(held.length >= 1, "the late fetch is held open");
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  await Promise.all(held);
  const next = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
  });
  assert.equal(next.get(subjectKey(ada)).name, "Ada");
  assert.equal(s.calls.length, 1);
});

test("a stale value is served at once and refreshed in the background", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  await first;

  s.clock.t = TTL * 2;
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  const served = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
    ctx,
  });
  assert.equal(served.get(subjectKey(ada)).name, "Ada"); // the old one, no waiting
  assert.equal(s.calls.length, 2);
  assert.equal(held.length, 1, "the refresh is held open past the response");

  // Meanwhile another caller neither refetches nor waits.
  const meanwhile = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
  });
  assert.equal(meanwhile.get(subjectKey(ada)).name, "Ada");
  assert.equal(s.calls.length, 2);

  s.calls[1].resolve({ [subjectKey(ada)]: profile("Ada Lovelace") });
  await Promise.all(held);
  const fresh = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
  });
  assert.equal(fresh.get(subjectKey(ada)).name, "Ada Lovelace");
  assert.equal(s.calls.length, 2);
});

test("a failed refresh keeps serving the stale value and tries again later", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  await first;

  s.clock.t = TTL * 2;
  const held = [];
  await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
    ctx: { waitUntil: (p) => held.push(p) },
  });
  s.calls[1].reject(new Error("authsu down"));
  await Promise.all(held);

  const again = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
  });
  assert.equal(again.get(subjectKey(ada)).name, "Ada");
  assert.equal(s.calls.length, 3, "a failure is not cached; the next call refreshes again");
});

test("past the stale window the value is no longer served", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  await first;
  s.clock.t = TTL * STALE_FACTOR + 1;
  const late = await resolveProfiles({}, [ada], {
    source: s.source,
    now: s.now,
    budgetMs: 5,
  });
  assert.equal(late.size, 0);
  assert.equal(s.calls.length, 2);
});

test("a subject the provider says is gone is cached as absent for the ttl", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [bot], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({ [subjectKey(bot)]: null });
  assert.equal((await first).size, 0);

  s.clock.t = TTL - 1;
  assert.equal((await resolveProfiles({}, [bot], { source: s.source, now: s.now })).size, 0);
  assert.equal(s.calls.length, 1, "absent is remembered");

  // After the ttl it is asked again, and now it exists.
  s.clock.t = TTL;
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  assert.equal((await resolveProfiles({}, [bot], { source: s.source, now: s.now, ctx })).size, 0);
  assert.equal(s.calls.length, 2);
  s.calls[1].resolve({ [subjectKey(bot)]: profile("Helper") });
  await Promise.all(held);
  const back = await resolveProfiles({}, [bot], {
    source: s.source,
    now: s.now,
  });
  assert.equal(back.get(subjectKey(bot)).name, "Helper");
});

test("a throwing source answers nothing, caches nothing, and never throws", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].reject(new Error("boom"));
  assert.equal((await first).size, 0);
  const second = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  assert.equal(s.calls.length, 2);
  s.calls[1].resolve({ [subjectKey(ada)]: profile("Ada") });
  assert.equal((await second).get(subjectKey(ada)).name, "Ada");
});

test("an omitted subject is not cached as absent", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({});
  assert.equal((await first).size, 0);
  const second = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  assert.equal(s.calls.length, 2);
  s.calls[1].resolve({ [subjectKey(ada)]: profile("Ada") });
  await second;
});

test("the cache is LRU: the least recently used subject is evicted", async () => {
  const fetched = [];
  const source = {
    ttlMs: 10 ** 9,
    async fetch(subjects) {
      fetched.push(...subjects.map(subjectKey));
      return new Map(subjects.map((s) => [subjectKey(s), profile(subjectKey(s))]));
    },
  };
  const person = (i) => ({ kind: "person", principal: `user:t:${i}` });
  const batch = (from, to) =>
    Array.from({ length: to - from }, (_, i) => person(from + i)).slice(0, MAX_SUBJECTS_PER_CALL);
  // Fill the cache to its cap in calls of the per-call maximum.
  for (let from = 0; from < MAX_CACHED_PROFILES; from += MAX_SUBJECTS_PER_CALL)
    await resolveProfiles({}, batch(from, from + MAX_SUBJECTS_PER_CALL), {
      source,
    });
  assert.equal(fetched.length, MAX_CACHED_PROFILES);
  // Touch 0, so 1 is now the oldest, then add one more subject.
  await resolveProfiles({}, [person(0)], { source });
  assert.equal(fetched.length, MAX_CACHED_PROFILES);
  await resolveProfiles({}, [person(MAX_CACHED_PROFILES)], { source });
  assert.equal(fetched.length, MAX_CACHED_PROFILES + 1);
  await resolveProfiles({}, [person(0)], { source });
  assert.equal(fetched.length, MAX_CACHED_PROFILES + 1, "0 survived");
  await resolveProfiles({}, [person(1)], { source });
  assert.equal(fetched.length, MAX_CACHED_PROFILES + 2, "1 was evicted and is fetched again");
});

test("resetProfileCache forgets everything", async () => {
  const s = scripted();
  const first = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada") });
  await first;
  resetProfileCache();
  const second = resolveProfiles({}, [ada], { source: s.source, now: s.now });
  await tick();
  assert.equal(s.calls.length, 2);
  s.calls[1].resolve({ [subjectKey(ada)]: profile("Ada") });
  await second;
});

// --- partial results: what a call could not answer, kept apart from "gone"

const people = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    kind: "person",
    principal: `user:t:p${from + i}`,
  }));
const agents = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    kind: "agent",
    principal: "user:t:ada",
    actorId: `agent-${from + i}`,
  }));

test("a call takes the gateway's 50 people and 50 agents together and drops nothing", async () => {
  const asked = [];
  const source = {
    ttlMs: TTL,
    async fetch(subjects) {
      asked.push(...subjects.map(subjectKey));
      return new Map(subjects.map((s) => [subjectKey(s), profile(subjectKey(s))]));
    },
  };
  const subjects = [...people(50), ...agents(50)];
  const result = await resolveProfilesDetailed({}, subjects, { source });
  assert.equal(result.profiles.size, 100);
  assert.equal(new Set(asked).size, 100);
  assert.deepEqual(result.omitted, []);
  assert.equal(result.complete, true);
  // The map-only wrapper answers the same.
  resetProfileCache();
  assert.equal((await resolveProfiles({}, subjects, { source })).size, 100);
});

test("subjects past the call cap are reported as omitted, not silently dropped", async () => {
  const source = {
    ttlMs: TTL,
    async fetch(subjects) {
      return new Map(subjects.map((s) => [subjectKey(s), profile("x")]));
    },
  };
  const subjects = people(MAX_SUBJECTS_PER_CALL + 3);
  const result = await resolveProfilesDetailed({}, subjects, { source });
  assert.equal(result.profiles.size, MAX_SUBJECTS_PER_CALL);
  assert.deepEqual(result.omitted.map(subjectKey), subjects.slice(-3).map(subjectKey));
  assert.equal(result.complete, false);
});

test("one slow batch does not hold back a fast one: each answers on its own", async () => {
  const s = scripted();
  const subjects = people(PROFILE_FETCH_BATCH + 2);
  const pending = resolveProfilesDetailed({}, subjects, {
    source: s.source,
    now: s.now,
    budgetMs: 20,
  });
  await tick();
  assert.equal(s.calls.length, 2, "the subjects are split into batches");
  // The second batch answers; the first never does within the budget.
  s.calls[1].resolve(
    Object.fromEntries(s.calls[1].subjects.map((x) => [subjectKey(x), profile("fast")])),
  );
  const result = await pending;
  assert.equal(result.profiles.size, 2, "the fast batch is served");
  assert.deepEqual(
    result.pending.map(subjectKey).sort(),
    s.calls[0].subjects.map(subjectKey).sort(),
    "the slow batch is reported pending",
  );
  assert.equal(result.complete, false);
  // The slow batch still fills the cache for the next call.
  s.calls[0].resolve(
    Object.fromEntries(s.calls[0].subjects.map((x) => [subjectKey(x), profile("slow")])),
  );
  await tick();
  const next = await resolveProfilesDetailed({}, subjects, {
    source: s.source,
    now: s.now,
  });
  assert.equal(next.profiles.size, subjects.length);
  assert.equal(next.complete, true);
});

test("a provider failure is reported failed; an omitted subject is unresolved; a gone one is absent", async () => {
  const s = scripted();
  const failing = resolveProfilesDetailed({}, [ada], {
    source: s.source,
    now: s.now,
  });
  await tick();
  s.calls[0].reject(new Error("authsu down"));
  const failed = await failing;
  assert.deepEqual(failed.failed.map(subjectKey), [subjectKey(ada)]);
  assert.equal(failed.complete, false);

  const omitted = resolveProfilesDetailed({}, [org], {
    source: s.source,
    now: s.now,
  });
  await tick();
  s.calls[1].resolve({});
  const unresolved = await omitted;
  assert.deepEqual(unresolved.failed.map(subjectKey), [subjectKey(org)]);
  assert.equal(unresolved.complete, false);

  const gone = resolveProfilesDetailed({}, [bot], {
    source: s.source,
    now: s.now,
  });
  await tick();
  s.calls[2].resolve({ [subjectKey(bot)]: null });
  const absent = await gone;
  assert.deepEqual(absent.absent.map(subjectKey), [subjectKey(bot)]);
  assert.deepEqual(absent.failed, []);
  assert.equal(absent.complete, true, "absent is a final answer, not a missing one");
});

test("a deployment with no source is complete: there is nothing to wait for", async () => {
  const result = await resolveProfilesDetailed({}, [ada], { source: null });
  assert.equal(result.complete, true);
  assert.equal(result.profiles.size, 0);
});

test("a late answer is reported pending, then served, without new author activity", async () => {
  const s = scripted();
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  const first = await resolveProfilesDetailed({}, [ada, bot], {
    source: s.source,
    now: s.now,
    budgetMs: 10,
    ctx,
  });
  assert.equal(first.profiles.size, 0);
  assert.equal(first.pending.length, 2);
  assert.ok(first.retryAfterMs > 0, "the caller is told when to ask again");
  s.calls[0].resolve({
    [subjectKey(ada)]: profile("Ada"),
    [subjectKey(bot)]: profile("Helper"),
  });
  await Promise.all(held);
  const retry = await resolveProfilesDetailed({}, [ada, bot], {
    source: s.source,
    now: s.now,
  });
  assert.equal(retry.profiles.size, 2);
  assert.equal(retry.complete, true);
  assert.equal(s.calls.length, 1, "the retry is served from the cache, no new fetch");
});

// --- bounded fan-out and an answer that stays what it was when returned

test("batches share one bound on concurrent source fetches, and each starts as another ends", async () => {
  const s = scripted();
  const batches = MAX_CONCURRENT_FETCHES + 3;
  const subjects = people(PROFILE_FETCH_BATCH * batches);
  const pending = resolveProfilesDetailed({}, subjects, {
    source: s.source,
    now: s.now,
    budgetMs: 1000,
  });
  await tick();
  assert.equal(s.calls.length, MAX_CONCURRENT_FETCHES, "only the bound starts at once");
  const answer = (call) =>
    call.resolve(Object.fromEntries(call.subjects.map((x) => [subjectKey(x), profile("ok")])));
  // One finishing frees a slot for the next batch; the bound is never passed.
  answer(s.calls[0]);
  await tick();
  assert.equal(s.calls.length, MAX_CONCURRENT_FETCHES + 1);
  const answered = new Set([s.calls[0]]);
  for (let round = 0; round < batches * 2; round++) {
    for (const call of s.calls)
      if (!answered.has(call)) {
        answered.add(call);
        answer(call);
      }
    await tick();
  }
  const result = await pending;
  assert.equal(result.profiles.size, subjects.length);
  assert.equal(result.complete, true);
  assert.equal(s.calls.length, batches);
});

test("the subjects in flight at once never exceed the old bound of six reads", async () => {
  let active = 0;
  let peak = 0;
  const source = {
    ttlMs: TTL,
    async fetch(batch) {
      active += batch.length;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= batch.length;
      return new Map(batch.map((x) => [subjectKey(x), profile("ok")]));
    },
  };
  const result = await resolveProfilesDetailed({}, [...people(50), ...agents(50)], {
    source,
    budgetMs: 5000,
  });
  assert.equal(result.profiles.size, 100);
  assert.ok(peak <= 6, `${peak} subjects were in flight at once`);
  assert.equal(MAX_CONCURRENT_FETCHES * PROFILE_FETCH_BATCH <= 6, true);
});

test("a fast batch is still delivered while a slow one holds a slot", async () => {
  const s = scripted();
  const subjects = people(PROFILE_FETCH_BATCH * 2);
  const pending = resolveProfilesDetailed({}, subjects, {
    source: s.source,
    now: s.now,
    budgetMs: 20,
  });
  await tick();
  assert.equal(s.calls.length, 2);
  s.calls[1].resolve(
    Object.fromEntries(s.calls[1].subjects.map((x) => [subjectKey(x), profile("fast")])),
  );
  const result = await pending;
  assert.equal(result.profiles.size, PROFILE_FETCH_BATCH);
  assert.equal(result.pending.length, PROFILE_FETCH_BATCH);
});

test("work that lands after the budget changes the cache, never the answer already returned", async () => {
  const s = scripted();
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  const result = await resolveProfilesDetailed({}, [ada, bot], {
    source: s.source,
    now: s.now,
    budgetMs: 10,
    ctx,
  });
  const snapshot = {
    keys: [...result.profiles.keys()],
    pending: result.pending.map(subjectKey),
    complete: result.complete,
    retryAfterMs: result.retryAfterMs,
  };
  assert.deepEqual(snapshot.keys, []);
  s.calls[0].resolve({ [subjectKey(ada)]: profile("Ada"), [subjectKey(bot)]: profile("Helper") });
  await Promise.all(held);
  await tick();
  assert.deepEqual([...result.profiles.keys()], snapshot.keys, "the returned map did not grow");
  assert.deepEqual(result.pending.map(subjectKey), snapshot.pending);
  assert.equal(result.complete, snapshot.complete);
  assert.throws(() => result.profiles.set("x", profile("x")), "the returned map is read-only");
  assert.ok(Object.isFrozen(result));
  // The cache did learn it.
  const next = await resolveProfilesDetailed({}, [ada, bot], { source: s.source, now: s.now });
  assert.equal(next.profiles.size, 2);
  assert.equal(s.calls.length, 1);
});

test("a source selector that throws is an incomplete failure, not a deployment with no profiles", async () => {
  // The default selector reads the environment; a throw there must not look
  // like "nothing to resolve". Every property read on this env throws.
  const env = new Proxy(
    {},
    {
      get() {
        throw new Error("misconfigured");
      },
    },
  );
  const result = await resolveProfilesDetailed(env, [ada, bot, ada]);
  assert.equal(result.profiles.size, 0);
  assert.deepEqual(result.failed.map(subjectKey), [subjectKey(ada), subjectKey(bot)]);
  assert.equal(result.complete, false);
  assert.ok(result.retryAfterMs > 0);
  // The map-only wrapper still answers an empty map, as before.
  assert.equal((await resolveProfiles(env, [ada])).size, 0);
});
