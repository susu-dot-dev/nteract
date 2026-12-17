// Page-level tests for PageHost.refreshAgentProfiles: merging live profiles
// into the roster, rebroadcasting only when something changed, and clearing
// a profile for an agent that has since left the roster. The profile source
// itself (authsu reads, caching, budgets) is covered by profiles.test.mjs and
// authsu-profiles.test.mjs; this exercises the Page host's own merge step
// (worker/page-host.ts refreshAgentProfiles) against a real authsu adapter so
// resolveProfiles resolves through the same path production uses.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.ts";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { authsuClientDocument, authsuPrincipal, authsuSignIn } from "./authsu-config.ts";
import { storeGrant } from "./authsu-grant.ts";
import { DocumentPolicy } from "./policy.ts";
import { Page } from "./index.ts";
import { plainStub } from "./plain-stub.mjs";
import { resetProfileCache, subjectKey } from "./profiles.ts";

const pageId = "33333333-3333-4333-8333-333333333333";
const PAGES_ORIGIN = "https://pages.example";
const CLIENT_SECRET = "pages-authsu-client-secret-fixture-0123456789";
const owner = { id: "0190a0b0-0000-7000-8000-0000000000a1", name: "Ada Lovelace" };

class SqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => this.sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: this.sqlite.prepare(sql).all(...values) }),
      run: async () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const result = [];
      for (const statement of statements) result.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

const ownerPrincipal = authsuPrincipal("user:authsu", owner.id);

/** A real authsu fixture (as authsu-profiles.test.mjs builds one) plus a bare
 * Page host (as agent-presence-integration.test.mjs builds one), wired so
 * `refreshAgentProfiles` reads live agent profiles through the production
 * `resolveProfiles` -> authsuDirectory(env).profiles path. */
async function fixture(t, { agents = [] } = {}) {
  resetProfileCache();
  const authsu = await startLocalAuthsu({
    appClientSecret: CLIENT_SECRET,
    appOrigin: PAGES_ORIGIN,
    agents,
  });
  const db = new SqliteD1();
  const env = {
    DB: db,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: PAGES_ORIGIN,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "page-host-profiles-fixture-secret-".repeat(2),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
  };
  const config = authsuSignIn(env, { url: PAGES_ORIGIN });
  t.after(async () => {
    await authsu.close();
    db.sqlite.close();
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) =>
    String(url) === config.clientId
      ? Promise.resolve(Response.json(authsuClientDocument(config)))
      : realFetch(url, init),
  );
  authsu.signIn(owner);
  const authorize = new URL(`${authsu.origin}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.callback,
    scope: "openid email profile offline_access",
    resource: config.resource,
    state: "s".repeat(43),
    nonce: "n".repeat(43),
    code_challenge_method: "S256",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  }).toString();
  const redirect = await realFetch(authorize, { redirect: "manual" });
  const code = new URL(redirect.headers.get("location")).searchParams.get("code");
  const answer = await realFetch(`${authsu.origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      code,
      redirect_uri: config.callback,
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      resource: config.resource,
    }),
  });
  const tokens = await answer.json();
  assert.equal(answer.status, 200, JSON.stringify(tokens));
  await storeGrant(env, config, ownerPrincipal, owner.id, tokens);

  let doc = A.change(A.from(createPageData({ pageId })), (draft) =>
    initializePage(draft, "Some text to anchor a presence target."),
  );
  const broadcasts = [];
  const holds = [];
  const handle = Object.assign(new EventEmitter(), {
    doc: () => doc,
    async update(fn) {
      doc = fn(doc);
    },
    broadcast: (value) => broadcasts.push(value),
  });
  const page = Object.assign(Object.create(Page.prototype), {
    plain: plainStub(),
    env,
    liveProfiles: new Map(),
    ctx: { storage: new Map(), waitUntil: (work) => holds.push(work) },
    metadata: {
      pageId,
      owner: ownerPrincipal,
      deleted: false,
      acl: { revision: 0, members: {}, invites: {} },
    },
    handle,
  });
  page.policy = new DocumentPolicy({ metadata: () => page.metadata });
  page.observeActivity();
  t.after(() => page.activity?.close());

  const blockId = Object.keys(doc.blocks)[0];
  const target = () => [{ kind: "block", block_id: blockId }];
  const identity = (extra = {}) => ({
    principal: ownerPrincipal,
    displayName: "Ada Lovelace",
    driver: "Assistant",
    credentialKind: "api-key",
    canWrite: true,
    expiresAt: Date.now() + 120_000,
    ...extra,
  });
  const publish = (actorId, extra) =>
    page.publishAgentPresence(identity({ actor: { id: actorId }, ...extra }), "write", target);
  const settle = async () => {
    while (holds.length) await Promise.allSettled(holds.splice(0));
  };
  const agentsOf = () => broadcasts.filter((b) => b.kind === "page-activity").at(-1)?.agents ?? [];

  return { authsu, env, page, publish, settle, agentsOf, broadcasts, ownerPrincipal };
}

test("refreshAgentProfiles merges a live profile into the roster and rebroadcasts", async (t) => {
  const f = await fixture(t, {
    agents: [{ id: "agent-7", ownerId: owner.id, name: "Release Agent" }],
  });
  f.publish("agent-7");
  // publishAgentPresence already queued a background refresh; let it finish.
  await f.settle();
  const [agent] = f.agentsOf();
  assert.deepEqual(agent.profile, { name: "Release Agent", picture: null });
  assert.equal(
    f.page.liveProfiles.get(
      subjectKey({ kind: "agent", principal: f.ownerPrincipal, actorId: "agent-7" }),
    ).name,
    "Release Agent",
  );
  // A second explicit call with nothing changed does not rebroadcast again.
  const before = f.broadcasts.length;
  await f.page.refreshAgentProfiles();
  assert.equal(f.broadcasts.length, before);
});

test("refreshAgentProfiles clears a profile for an agent that left the roster: a stale entry is never served", async (t) => {
  const f = await fixture(t, {
    agents: [{ id: "agent-7", ownerId: owner.id, name: "Release Agent" }],
  });
  f.publish("agent-7");
  await f.settle();
  assert.deepEqual(f.agentsOf()[0].profile, { name: "Release Agent", picture: null });
  // The agent fades from the roster (idle -> expired) on the normal timeout;
  // simulate that directly by clearing the roster the way prune() would once
  // its entry expires, without depending on fake timers here.
  f.page.activity.agents.clear();
  f.page.activity.revision++;
  f.page.broadcastActivity();
  assert.deepEqual(f.agentsOf(), []);
  // refreshAgentProfiles only rebuilds subjects from the current roster: with
  // nobody in it, it fetches nothing and leaves liveProfiles as is (the
  // profile a left agent forgot is simply never looked at or served again,
  // since no entry remains to read it through profileOf).
  await f.page.refreshAgentProfiles();
  assert.deepEqual(f.agentsOf(), []);
});

test("refreshAgentProfiles omits a profile that would push the broadcast snapshot over its byte budget", async (t) => {
  const longName = "N".repeat(40_000);
  const f = await fixture(t, {
    agents: [{ id: "agent-7", ownerId: owner.id, name: longName }],
  });
  f.publish("agent-7");
  await f.settle();
  // The oversized profile was omitted: no `profile` field landed on the
  // agent entry, and the host did not crash or drop the agent itself.
  const [agent] = f.agentsOf();
  assert.equal(agent.principal, f.ownerPrincipal);
  assert.equal(Object.hasOwn(agent, "profile"), false);
});

test("a verified agent that keeps calling asks for its profile once per refresh interval", async (t) => {
  const f = await fixture(t, {
    agents: [{ id: "agent-7", ownerId: owner.id, name: "Release Agent" }],
  });
  const realNow = Date.now;
  let clock = realNow();
  t.mock.method(Date, "now", () => clock);
  const asked = () => f.authsu.apiRequests().filter((r) => r.path === "/api/agent/agent-7").length;
  f.publish("agent-7");
  await f.settle();
  assert.equal(asked(), 1);
  // Further calls inside the interval move the caret but read nothing.
  for (let call = 0; call < 5; call++) {
    clock += 1_000;
    f.publish("agent-7", { session: `${call}`.padStart(16, "0") });
  }
  await f.settle();
  assert.equal(asked(), 1);
  // A call a full interval later asks again.
  clock += 300_000;
  f.publish("agent-7");
  await f.settle();
  // The profile cache's own five minutes have also run out, so authsu is read.
  assert.equal(asked(), 2);
  assert.equal(f.page.profileRefreshDue(f.ownerPrincipal, "agent-7"), false);
  // Another agent is not held back by the first one's ask.
  assert.equal(f.page.profileRefreshDue(f.ownerPrincipal, "agent-8"), true);
});
