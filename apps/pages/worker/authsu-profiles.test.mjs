import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authsuProfiles,
  fetchProfile,
  FAILURE_MS,
  FRESH_MS,
  parseProfile,
  profileAction,
  profileKey,
  profileTransition,
} from "./authsu-profiles.ts";

const ISSUER = "https://auth.example";
const AGENT = "0190a0b0-0000-7000-8000-00000000b001";
const ORG = "0190a0b0-0000-7000-8000-00000000a001";
const USER = "0190a0b0-0000-7000-8000-00000000c001";
const value = (name = "Ada", picture = null) => ({ name, picture });

// --- the pure transition function, over every state and every event -------

const STATES = {
  absent: { name: "absent" },
  fetching: { name: "fetching", generation: 1, deadline: 1000, stale: value("Old") },
  fresh: { name: "fresh", value: value(), until: 1000 },
  "known-absent": { name: "known-absent", until: 1000 },
  failed: { name: "failed", stale: value("Old"), until: 1000 },
  expired: { name: "expired" },
};

test("start: only an absent, expired or over entry begins a fetch, and it keeps the last value", () => {
  const event = (now) => ({ type: "start", generation: 2, now, deadline: now + 500 });
  for (const name of ["absent", "expired"])
    assert.deepEqual(profileTransition(STATES[name], event(10)).state, {
      name: "fetching",
      generation: 2,
      deadline: 510,
      stale: null,
    });
  // Live entries refuse a second fetch.
  for (const name of ["fetching", "fresh", "known-absent", "failed"])
    assert.ok(profileTransition(STATES[name], event(10)).rejected, name);
  // Once over, each starts one; a value or a failure carries forward as stale.
  assert.equal(profileTransition(STATES.fresh, event(1000)).state.stale.name, "Ada");
  assert.equal(profileTransition(STATES.failed, event(1000)).state.stale.name, "Old");
  assert.equal(profileTransition(STATES.fetching, event(1000)).state.stale.name, "Old");
  assert.equal(profileTransition(STATES["known-absent"], event(1000)).state.stale, null);
});

test("settle, absent and fail change only the running fetch they name", () => {
  const events = {
    settle: { type: "settle", generation: 1, now: 5, value: value("New"), until: 50 },
    absent: { type: "absent", generation: 1, until: 50 },
    fail: { type: "fail", generation: 1, now: 5, until: 50 },
  };
  for (const [type, event] of Object.entries(events)) {
    for (const name of Object.keys(STATES))
      if (name !== "fetching")
        assert.deepEqual(profileTransition(STATES[name], event), {
          state: STATES[name],
          rejected: "not the running fetch",
        });
    // A late answer from another generation changes nothing.
    assert.ok(profileTransition(STATES.fetching, { ...event, generation: 9 }).rejected, type);
  }
  assert.deepEqual(profileTransition(STATES.fetching, events.settle).state, {
    name: "fresh",
    value: value("New"),
    until: 50,
  });
  // A value that would already be over leaves nothing.
  assert.deepEqual(
    profileTransition(STATES.fetching, { ...events.settle, until: 5 }).state,
    STATES.expired,
  );
  assert.deepEqual(profileTransition(STATES.fetching, events.absent).state, {
    name: "known-absent",
    until: 50,
  });
  assert.deepEqual(profileTransition(STATES.fetching, events.fail).state, {
    name: "failed",
    stale: value("Old"),
    until: 50,
  });
  assert.deepEqual(
    profileTransition(STATES.fetching, { ...events.fail, until: 5 }).state,
    STATES.expired,
  );
});

test("expire ends a value, an absence, a failure or a fetch only when it is over", () => {
  for (const name of ["fetching", "fresh", "known-absent", "failed"]) {
    assert.equal(
      profileTransition(STATES[name], { type: "expire", now: 999 }).rejected,
      "not yet over",
    );
    assert.deepEqual(
      profileTransition(STATES[name], { type: "expire", now: 1000 }).state,
      STATES.expired,
    );
  }
  for (const name of ["absent", "expired"])
    assert.equal(
      profileTransition(STATES[name], { type: "expire", now: 5000 }).rejected,
      "nothing to expire",
    );
});

test("drop ends any entry at once, and a late answer from the dropped fetch changes nothing", () => {
  for (const name of Object.keys(STATES))
    assert.deepEqual(profileTransition(STATES[name], { type: "drop" }).state, STATES.expired);
  const dropped = profileTransition(STATES.fetching, { type: "drop" }).state;
  assert.ok(
    profileTransition(dropped, {
      type: "settle",
      generation: 1,
      now: 5,
      value: value("Late"),
      until: 50,
    }).rejected,
  );
  assert.ok(profileTransition(STATES.fresh, { type: "bogus" }).rejected);
});

test("profileAction maps each state to what a read does", () => {
  assert.equal(profileAction(STATES.fresh, 999), "use");
  assert.equal(profileAction(STATES.fresh, 1000), "start");
  assert.equal(profileAction(STATES["known-absent"], 999), "absent");
  assert.equal(profileAction(STATES.failed, 999), "failed");
  assert.equal(profileAction(STATES.fetching, 999), "wait");
  assert.equal(profileAction(STATES.fetching, 1000), "start");
  assert.equal(profileAction(STATES.absent, 0), "start");
  assert.equal(profileAction(STATES.expired, 0), "start");
});

// --- parsing -----------------------------------------------------------

test("a picture is kept only as a URL on the issuer's origin", () => {
  const url = `${ISSUER}/picture/abc/256`;
  assert.deepEqual(parseProfile(ISSUER, { name: " Ada ", picture: url }), {
    name: "Ada",
    picture: url,
  });
  for (const picture of [
    undefined,
    null,
    "sprite:fox",
    "monogram:blue:AB",
    "https://elsewhere.example/p.png",
    "javascript:alert(1)",
    7,
  ])
    assert.equal(parseProfile(ISSUER, { name: "Ada", picture }).picture, null, String(picture));
  for (const bad of [null, [], "x", {}, { name: 1 }, { name: "  " }, { name: "x".repeat(129) }])
    assert.equal(parseProfile(ISSUER, bad), null);
});

// --- fetching ----------------------------------------------------------

const json = (body, status = 200) => Response.json(body, { status });

test("an agent and an organization are plain GETs with the bearer token, never redirected", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    return json({ id: "x", name: "Robo", picture: `${ISSUER}/picture/t/256`, status: "active" });
  };
  const agent = await fetchProfile(fetcher, ISSUER, "agent", AGENT, "tok");
  assert.deepEqual(agent, {
    type: "found",
    value: { name: "Robo", picture: `${ISSUER}/picture/t/256` },
  });
  const org = await fetchProfile(fetcher, ISSUER, "org", ORG, "tok");
  assert.equal(org.type, "found");
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${ISSUER}/api/agent/${AGENT}`, `${ISSUER}/api/org/${ORG}`],
  );
  for (const { init } of calls) {
    assert.equal(init.headers.authorization, "Bearer tok");
    assert.equal(init.redirect, "manual");
  }
});

test("a person is looked up in the organization directory by memberId", async () => {
  let call;
  const fetcher = async (url, init) => {
    call = { url: String(url), init };
    return json({ members: [{ id: USER, name: "Grace" }] });
  };
  const found = await fetchProfile(fetcher, ISSUER, "user", USER, "tok", ORG);
  assert.deepEqual(found, { type: "found", value: { name: "Grace", picture: null } });
  assert.equal(call.url, `${ISSUER}/api/org/${ORG}/directory`);
  assert.deepEqual(JSON.parse(call.init.body), { memberId: USER });
  // Without an organization there is nothing to ask.
  assert.deepEqual(await fetchProfile(fetcher, ISSUER, "user", USER, "tok"), {
    type: "unauthorized",
  });
  // The directory answers for another id, or for nobody: not found.
  const other = async () => json({ members: [{ id: AGENT, name: "Else" }] });
  assert.deepEqual(await fetchProfile(other, ISSUER, "user", USER, "tok", ORG), {
    type: "not-found",
  });
});

test("each authsu status maps to one outcome", async () => {
  const outcome = (status, body = {}) =>
    fetchProfile(async () => json(body, status), ISSUER, "agent", AGENT, "t");
  assert.equal((await outcome(401)).type, "unauthorized");
  assert.equal((await outcome(403)).type, "unauthorized");
  assert.equal((await outcome(404)).type, "not-found");
  assert.equal((await outcome(400)).type, "not-found");
  for (const status of [429, 500, 503]) assert.equal((await outcome(status)).type, "unavailable");
  assert.equal((await outcome(200, { name: 3 })).type, "not-found");
  const throwing = () =>
    fetchProfile(async () => Promise.reject(new Error("net")), ISSUER, "agent", AGENT, "t");
  assert.equal((await throwing()).type, "unavailable");
  // A redirect is never followed: it is a failed fetch, not a found profile.
  let followed = false;
  const redirected = await fetchProfile(
    async (url, init) => {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://x.example" } });
    },
    ISSUER,
    "agent",
    AGENT,
    "t",
  );
  assert.equal(followed, false);
  assert.equal(redirected.type, "unavailable");
});

test("ids that are not plain identifiers never reach authsu", async () => {
  let called = 0;
  const fetcher = async () => (called++, json({ name: "x" }));
  for (const id of ["", "../etc", "a/b", "a b", "x".repeat(129)])
    assert.equal((await fetchProfile(fetcher, ISSUER, "agent", id, "t")).type, "not-found");
  assert.equal(called, 0);
});

// --- the table, with virtual time -------------------------------------

function clock() {
  const state = { t: 1_000_000 };
  return {
    state,
    now: () => state.t,
    sleep: async (ms) => {
      state.t += ms;
    },
  };
}

function table(fetcher, options = {}) {
  const c = clock();
  const profiles = authsuProfiles({ fetcher, now: c.now, sleep: c.sleep, ...options });
  return { c, profiles };
}

const request = (extra = {}) => ({
  kind: "agent",
  id: AGENT,
  owner: "user:authsu:a",
  token: "t",
  ...extra,
});

test("a fresh answer is used for five minutes, then asked for again", async () => {
  let calls = 0;
  const { c, profiles } = table(async () => (calls++, json({ name: `Robo ${calls}` })));
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo 1");
  c.state.t += FRESH_MS - 1;
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo 1");
  assert.equal(calls, 1);
  c.state.t += 1;
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo 2");
  assert.equal(calls, 2);
});

test("a read with no usable token is answered from the table and never asks authsu", async () => {
  let calls = 0;
  const { c, profiles } = table(async () => (calls++, json({ name: "Robo" })));
  assert.equal(await profiles.read(ISSUER, request({ token: null })), null);
  assert.equal(calls, 0);
  await profiles.read(ISSUER, request());
  c.state.t += FRESH_MS + 1;
  // The value is over, but with no token it is the fallback.
  assert.equal((await profiles.read(ISSUER, request({ token: null }))).name, "Robo");
  assert.equal(calls, 1);
});

test("a transient failure is retried once, then the last known value is served", async () => {
  let calls = 0;
  let mode = "ok";
  const { c, profiles } = table(async () => {
    calls++;
    return mode === "ok" ? json({ name: "Robo" }) : json({}, 503);
  });
  await profiles.read(ISSUER, request());
  c.state.t += FRESH_MS + 1;
  mode = "down";
  const before = calls;
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo");
  assert.equal(calls - before, 2, "one try and one retry");
  // The failure is kept briefly so a dead authsu is not asked on every read.
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo");
  assert.equal(calls - before, 2);
  c.state.t += FAILURE_MS;
  mode = "ok";
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo");
  assert.equal(calls - before, 3);
});

test("a failure with nothing known yields null so the caller shows its fallback", async () => {
  let calls = 0;
  const { profiles } = table(async () => (calls++, json({}, 500)));
  assert.equal(await profiles.read(ISSUER, request()), null);
  assert.equal(calls, 2);
});

test("a retry that succeeds is used and cached", async () => {
  let calls = 0;
  const { profiles } = table(async () => (++calls === 1 ? json({}, 503) : json({ name: "Robo" })));
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo");
  assert.equal(calls, 2);
  assert.equal(profiles.state(ISSUER, "agent", AGENT, "user:authsu:a").name, "fresh");
});

test("not found is remembered for the same five minutes and is never an error", async () => {
  let calls = 0;
  const { c, profiles } = table(async () => (calls++, json({}, 404)));
  assert.equal(await profiles.read(ISSUER, request()), null);
  assert.equal(await profiles.read(ISSUER, request()), null);
  assert.equal(calls, 1);
  c.state.t += FRESH_MS;
  await profiles.read(ISSUER, request());
  assert.equal(calls, 2);
});

test("a dead token (401 or 403) is not retried and answers null", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const { profiles } = table(async () => (calls++, json({}, status)));
    const warn = console.warn;
    const lines = [];
    console.warn = (line) => lines.push(line);
    try {
      assert.equal(await profiles.read(ISSUER, request()), null);
    } finally {
      console.warn = warn;
    }
    assert.equal(calls, 1);
    assert.deepEqual(
      lines.map((l) => JSON.parse(l)),
      [{ event: "pages.authsu.profile", state: "unauthorized" }],
    );
  }
});

test("a revoked person: the next fetch is refused and the display falls back without an error", async () => {
  let revoked = false;
  const { c, profiles } = table(async () => (revoked ? json({}, 401) : json({ name: "Robo" })));
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo");
  revoked = true;
  c.state.t += FRESH_MS;
  const warn = console.warn;
  console.warn = () => {};
  try {
    // A dead token never serves the old value, now or on the reads after it.
    assert.equal(await profiles.read(ISSUER, request()), null);
    assert.equal(profiles.state(ISSUER, "agent", AGENT, "user:authsu:a").name, "absent");
    assert.equal(await profiles.read(ISSUER, request({ token: null })), null);
  } finally {
    console.warn = warn;
  }
});

test("concurrent reads of one key share one fetch and none awaits another's promise", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { profiles } = table(
    async () => {
      calls++;
      await gate;
      return json({ name: "Robo" });
    },
    {
      // Real timers, so the waiters' own polling runs against the clock.
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  );
  const reads = [1, 2, 3].map(() => profiles.read(ISSUER, request()));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(profiles.inFlight(), 1);
  release();
  const answers = await Promise.all(reads);
  assert.deepEqual(
    answers.map((a) => a.name),
    ["Robo", "Robo", "Robo"],
  );
  assert.equal(calls, 1);
});

test("one person's cache hit never answers for another person's agent", async () => {
  const seen = [];
  const { profiles } = table(async (_url, init) => {
    seen.push(init.headers.authorization);
    return init.headers.authorization === "Bearer one" ? json({ name: "Mine" }) : json({}, 404);
  });
  const mine = await profiles.read(ISSUER, request({ owner: "user:authsu:one", token: "one" }));
  const theirs = await profiles.read(ISSUER, request({ owner: "user:authsu:two", token: "two" }));
  assert.equal(mine.name, "Mine");
  assert.equal(theirs, null);
  assert.equal(seen.length, 2);
  assert.notEqual(
    profileKey(ISSUER, "agent", AGENT, "user:authsu:one"),
    profileKey(ISSUER, "agent", AGENT, "user:authsu:two"),
  );
  // A name or organization is the same for every reader, so one key serves all.
  assert.equal(
    profileKey(ISSUER, "org", ORG, "user:authsu:one"),
    profileKey(ISSUER, "org", ORG, "user:authsu:two"),
  );
  assert.notEqual(profileKey(ISSUER, "org", ORG), profileKey("https://other.example", "org", ORG));
});

test("drop forgets an entry so the next read asks authsu, and a late answer changes nothing", async () => {
  let calls = 0;
  const { profiles } = table(async () => json({ name: `Robo ${++calls}` }));
  await profiles.read(ISSUER, request());
  profiles.drop(ISSUER, "agent", AGENT, "user:authsu:a");
  assert.equal(profiles.state(ISSUER, "agent", AGENT, "user:authsu:a").name, "absent");
  assert.equal((await profiles.read(ISSUER, request())).name, "Robo 2");
});

test("a write that drops a key while its fetch runs is not undone by that fetch's late answer", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const { profiles } = table(
    async () => {
      calls++;
      if (calls === 1) await gate;
      return json({ name: calls === 1 ? "Before the write" : "After the write" });
    },
    { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  );
  const slow = profiles.read(ISSUER, request());
  await new Promise((resolve) => setTimeout(resolve, 10));
  profiles.drop(ISSUER, "agent", AGENT, "user:authsu:a");
  const next = await profiles.read(ISSUER, request());
  assert.equal(next.name, "After the write");
  release();
  await slow;
  // The late answer carried the pre-write name; it must not replace the newer one.
  assert.equal(
    profiles.state(ISSUER, "agent", AGENT, "user:authsu:a").value.name,
    "After the write",
  );
});

test("the table holds at most maxEntries and never more than six fetches at once", async () => {
  const { profiles } = table(async (url) => json({ name: String(url).slice(-4) }), {
    maxEntries: 3,
  });
  for (let i = 0; i < 6; i++)
    await profiles.read(ISSUER, request({ id: `agent-${String(i).padStart(4, "0")}` }));
  assert.equal(profiles.size(), 3);

  let running = 0;
  let peak = 0;
  const wide = table(
    async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return json({ name: "x" });
    },
    { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  );
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      wide.profiles.read(ISSUER, request({ id: `agent-${String(i).padStart(4, "0")}` })),
    ),
  );
  assert.ok(peak <= 6, `peak ${peak}`);
});
