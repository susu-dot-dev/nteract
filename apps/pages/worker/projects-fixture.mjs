// Test support for the Catalog, Project and Page hosts over in-memory
// storage. projects.test.mjs and move-page.test.mjs share it; the Worker
// never imports it.
import { placeCatalog } from "./catalog-recipients.ts";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { readRevision } from "./operation-journal.ts";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import worker, { Catalog, Page, Space } from "./index.ts";
import { DocumentPolicy } from "./policy.ts";
import { plainStub } from "./plain-stub.mjs";
import { createProfilesFixture } from "./profiles-fixture.mjs";
import { recordOrganizationMemberships, resetMembershipCache } from "./organization-memberships.ts";
import { operationKey } from "./mutations.ts";
import { browserSession, SESSION_SECRET, sharesAsPerson } from "./browser-session-fixture.mjs";
import { LOCATION_SHAPE_KEY, shapeState } from "./location-shape.ts";

/** A response as a Durable Object stub returns it on Cloudflare Workers: its
 * headers refuse writes. Node's own responses allow them, so code that sets a
 * header on a host's answer would pass here and throw in production. */
export function immutableHeaders(response) {
  for (const write of ["set", "append", "delete"])
    response.headers[write] = () => {
      throw new TypeError("Can't modify immutable headers.");
    };
  return response;
}

export class Storage {
  values = new Map();
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key)) await this.put(name, entry);
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    if (Array.isArray(key)) {
      let count = 0;
      for (const name of key) if (this.values.delete(name)) count++;
      return count;
    }
    return this.values.delete(key);
  }
  async sync() {}
  /** The armed alarm's time in ms, or null; a test fires it by calling the
   * object's `alarm()`. */
  alarmAt = null;
  async setAlarm(at) {
    this.alarmAt = at instanceof Date ? at.getTime() : at;
  }
  async getAlarm() {
    return this.alarmAt;
  }
  async deleteAlarm() {
    this.alarmAt = null;
  }
  async list({ prefix = "", startAfter, limit = Infinity } = {}) {
    return new Map(
      [...this.values]
        .filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limit),
    );
  }
}

/** Real Catalog, Project and Page hosts over in-memory storage. Page hosts stub
 * only native sync: documents load from the bytes the Page records. */
/** `storage(principal)` builds a Catalog's storage; the default has no
 * transactions, as the lightest storage above does.
 *
 * With `kilo`, the deployment signs in with Kilo beside a fake Kilo, and
 * owner, member and stranger call with Kilo agent tokens. `kilo` maps each of
 * them to the organizations (`[{ id, name }]`) Kilo reports for them;
 * `organizations(who, list)` changes that list and mints a new token, so the
 * next call makes a new exchange. With `memberSearch` too, the fake Kilo sends
 * a member search proof, advertises `member_search` and answers member
 * searches; `capabilities` replaces what it advertises.
 *
 * Body-text search is off unless `search` is true: the tests built on this
 * fixture measure their own feature, and the default Catalog storage has no
 * SQLite to index into. The comment inbox push is off for the same
 * reasons. */
export async function world(
  t,
  {
    index = "1",
    storage: newStorage = () => new Storage(),
    organizations: initialOrganizations,
    kilo: legacyOrganizations,
    authsu,
    memberSearch: _memberSearch = false,
    capabilities: _capabilities,
    search = false,
  } = {},
) {
  const auth = createAuthsuFixture();
  const kilo = null;
  if (!authsu) t.mock.method(globalThis, "fetch", auth.fetch);
  const owner = `user:anaconda-fixture:${auth.subject}`;
  const member = "user:anaconda-fixture:member-user";
  const stranger = "user:anaconda-fixture:stranger-user";
  const principals = { owner, member, stranger };
  const defaultOrgs = {
    owner: "org-owner-fixture",
    member: "org-member-fixture",
    stranger: "org-stranger-fixture",
  };
  const tokens = {
    owner: auth.token({ orgId: defaultOrgs.owner }),
    member: auth.token({ userId: "member-user", orgId: defaultOrgs.member }),
    stranger: auth.token({ userId: "stranger-user", orgId: defaultOrgs.stranger }),
    reader: auth.token({ scopes: ["pages:read"], orgId: defaultOrgs.owner }),
  };
  const db = sqliteD1(t).open();
  const providerEnv = {
    ...(authsu ?? auth.env),
  };
  const profiles = createProfilesFixture(t, {
    env: providerEnv,
    installWebSocket: false,
  });
  const pages = new Map();
  const projects = new Map();
  const catalogs = new Map();
  const jobs = [];
  // Inject a failure into the next request to one object: "before" fails
  // without reaching it, "lost" drops the response after it ran.
  const faults = new Map();
  // Runs before every lifecycle-state read; a test can delay or stall it.
  const hooks = { lifecycle: null };
  // A hook may return a Response to answer in the Page's place.
  const faulty = (id, target) => ({
    fetch: async (request, init) => {
      if (hooks.lifecycle && new URL(request.url).pathname === "/internal/lifecycle-state") {
        const replaced = await hooks.lifecycle(id, init?.signal);
        if (replaced instanceof Response) return replaced;
      }
      const pathname = new URL(request.url).pathname;
      const isOwnerLookup =
        pathname === "/internal/space/content" || pathname === "/internal/lifecycle-owner";
      const fault = faults.get(id);
      if (fault === "before" && !isOwnerLookup) {
        faults.delete(id);
        return Response.json({ error: "Injected outage" }, { status: 500 });
      }
      const response = await target().fetch(request);
      if (fault === "lost" && !isOwnerLookup) {
        faults.delete(id);
        return Response.json({ error: "Lost response" }, { status: 500 });
      }
      if (fault && typeof fault === "object" && fault.mode === "lost" && pathname === fault.path) {
        faults.delete(id);
        return Response.json({ error: "Lost response" }, { status: 500 });
      }
      return immutableHeaders(response);
    },
  });
  const env = {
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    ...providerEnv,
    DB: db,
    PROFILES: profiles.namespace,
    ...(index && { PAGES_CATALOG_INDEX: index }),
    ...(!search && { PAGES_SEARCH_INDEX: "false" }),
    PAGES_COMMENT_INBOX: "false",
    PAGES: { getByName: (id) => faulty(id, () => pageHost(id)) },
    PROJECTS: {
      getByName: (id) =>
        faulty(id, () => {
          if (!projects.has(id))
            projects.set(id, new Space({ id: { name: id }, storage: new Storage() }, env));
          return projects.get(id);
        }),
    },
    CATALOGS: {
      getByName(principal) {
        if (!catalogs.has(principal))
          catalogs.set(
            principal,
            new Catalog(
              {
                id: { name: principal },
                storage: newStorage(principal),
                waitUntil: (promise) => jobs.push(promise),
              },
              env,
            ),
          );
        return catalogs.get(principal);
      },
    },
  };
  function pageHost(id) {
    if (pages.has(id)) return pages.get(id);
    const storage = new Storage();
    const page = Object.assign(Object.create(Page.prototype), {
      env,
      ready: Promise.resolve(),
      tail: Promise.resolve(),
      ctx: { id: { name: id }, storage, waitUntil: (promise) => jobs.push(promise) },
      wires: new Set(),
      serverSenderId: "server-sender",
      repo: {
        async import(bytes) {
          let doc = A.load(bytes);
          return {
            doc: () => doc,
            async update(fn) {
              doc = fn(doc);
            },
            broadcast() {},
            on() {},
            off() {},
          };
        },
        async flush() {},
        async delete() {},
      },
    });
    page.plain = plainStub(page.repo);
    page.policy = new DocumentPolicy({
      metadata: (identity) => page.enforcedMetadata(identity),
      projectUnavailable: (identity) => page.projectUnavailable(identity),
    });
    pages.set(id, page);
    return page;
  }
  const tokenUser = { owner: auth.subject, member: "member-user", stranger: "stranger-user" };
  const mintOrgToken = (who, list) => {
    const orgId = Array.isArray(list) && list.length > 0 ? list[0]?.id : undefined;
    if (tokenUser[who])
      tokens[who] = auth.token({ userId: tokenUser[who], ...(orgId && { orgId }) });
    if (who === "owner")
      tokens.reader = auth.token({
        userId: auth.subject,
        scopes: ["pages:read"],
        ...(orgId && { orgId }),
      });
  };
  const organizations = async (who, list, observedAt = Date.now()) => {
    resetMembershipCache();
    await recordOrganizationMemberships(env, principals[who], list, observedAt);
    mintOrgToken(who, list);
  };
  const orgSeed = initialOrganizations ?? legacyOrganizations;
  if (orgSeed) {
    resetMembershipCache();
    const now = Date.now();
    for (const [who, list] of Object.entries(orgSeed))
      if (principals[who]) {
        await recordOrganizationMemberships(env, principals[who], list, now);
        mintOrgToken(who, list);
      }
  }
  const names = { owner: "Fixture Person", member: "Fixture Person", stranger: "Fixture Person" };
  const sessions = new Map();
  /** What `who` signs a call with: their agent credential, or for sharing
   * their browser session. The `reader` is only a read-scoped API key. */
  const credential = async (who, path, operation, person = sharesAsPerson(path, operation)) => {
    if (!principals[who] || !person) return { authorization: `Bearer ${tokens[who]}` };
    if (!sessions.has(who))
      sessions.set(
        who,
        browserSession(env, principals[who], {
          origin: "https://pages.invalid",
          displayName: names[who],
        }),
      );
    return sessions.get(who);
  };
  const request = async (who, path, body, person) =>
    new Request(`https://pages.invalid${path}`, {
      method: "POST",
      headers: {
        ...(await credential(who, path, body.operation, person)),
        "x-pages-driver": "Projects test",
      },
      body: JSON.stringify(body),
    });
  /** The public HTTP tool route, through the gateway. A body that isn't
   * JSON comes back as its text. */
  const call = async (who, operation, args = {}, person = undefined) => {
    const response = await worker.fetch(
      await request(who, "/api/tools", { operation, arguments: args }, person),
      env,
    );
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text, headers: response.headers };
    }
  };
  /** A request to one of the REST routes (GET /api/pages, PUT|DELETE
   * /api/pages/<id>/tags/<tag>), through the gateway. */
  const rest = async (who, method, path) => {
    const response = await worker.fetch(
      new Request(`https://pages.invalid${path}`, {
        method,
        headers: { authorization: `Bearer ${tokens[who]}`, "x-pages-driver": "Projects test" },
      }),
      env,
    );
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text), headers: response.headers };
    } catch {
      return { status: response.status, body: text, headers: response.headers };
    }
  };
  /** A call as the 3548b9750 gateway sent it: Space names, straight to the
   * caller's Catalog, without the Project API. */
  const oldGateway = async (who, operation, args = {}) => {
    const response = await env.CATALOGS.getByName(who === "owner" ? owner : member).fetch(
      await request(who, "/internal/catalog", {
        operation,
        arguments: args,
        ...(operation === "create_space" || operation === "create_page"
          ? {
              org_id: defaultOrgs[who] ?? defaultOrgs.owner,
              org_quota: { limit: 250, active_count: 0, trash_count: 0 },
            }
          : {}),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  /** One MCP tools/call through the gateway. */
  const mcp = async (who, name, args = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: {
          ...(await credential(who, "/mcp", name)),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      // MCP results carry links, so the gateway needs its public origin.
      { ...env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" },
    );
    const { result } = await response.json();
    return {
      isError: result.isError === true,
      content: result.content,
      body: result.content[0].type === "text" ? JSON.parse(result.content[0].text) : undefined,
      structured: result.structuredContent,
    };
  };
  let keys = 0;
  const key = () => `projects-test-${++keys}-${crypto.randomUUID()}`;
  const createProject = async (title = "Launch", descriptionOrExtra) => {
    const extra =
      typeof descriptionOrExtra === "string"
        ? { description: descriptionOrExtra }
        : (descriptionOrExtra ?? {});
    const created = await call("owner", "create_project", {
      title,
      ...(!orgSeed && { visibility: "private" }),
      ...extra,
      nonce: key(),
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    return created.body;
  };
  const seedProjectMember = async (projectId, principal, role) => {
    const space = projects.get(projectId);
    const record = await space.ctx.storage.get("space/record");
    const acl = structuredClone(record.acl ?? { revision: 0, members: {}, invites: {} });
    acl.revision = (acl.revision ?? 0) + 1;
    acl.members ??= {};
    const previous = acl.members[principal];
    acl.members[principal] = {
      role,
      generation: (previous?.generation ?? 0) + 1,
      changedAtRevision: acl.revision,
    };
    await space.ctx.storage.put("space/record", { ...record, acl });
    return acl.revision;
  };
  const seedPageMember = async (pageId, principal, role) => {
    const page = pages.get(pageId);
    const acl = structuredClone(page.metadata.acl ?? { revision: 0, members: {}, invites: {} });
    acl.revision = (acl.revision ?? 0) + 1;
    acl.members ??= {};
    const previous = acl.members[principal];
    acl.members[principal] = {
      role,
      generation: (previous?.generation ?? 0) + 1,
      changedAtRevision: acl.revision,
      ...(previous?.displayName && { displayName: previous.displayName }),
    };
    await page.installAccess({ ...page.metadata, acl });
    return acl.revision;
  };
  const createPage = async (args, who = "owner") => {
    const created = await call(who, "create_page", {
      title: "Untitled",
      nonce: key(),
      ...args,
    });
    return created;
  };
  const heads = (pageId) => A.getHeads(pages.get(pageId).handle.doc());
  /** `who` has used Pages, so hosts deliver to its Catalog
   * (catalog-recipients.ts). */
  const arrive = (who) => {
    const principal = who === "owner" ? owner : member;
    return placeCatalog(env, env.CATALOGS.getByName(principal).ctx.storage, principal);
  };
  const catalogStorage = (principal = owner) => env.CATALOGS.getByName(principal).ctx.storage;
  /** The storage key of `principal`'s receipt for `nonce` in `lane`. */
  const receiptKey = (nonce, principal = owner, lane = "catalog") =>
    operationKey({ nonce }, { principal }, lane);
  /** `principal`'s Catalog receipt for `nonce`, or undefined. */
  const receipt = async (nonce, principal = owner) =>
    catalogStorage(principal).get(await receiptKey(nonce, principal));
  /** A revision handle of the Page as it is now, minted in its host. */
  const revision = (pageId) => readRevision(pages.get(pageId).ctx.storage, "page", heads(pageId));
  /** Run every held background job, including ones they start, to the end. */
  const settle = async () => {
    while (jobs.length) await Promise.allSettled(jobs.splice(0));
  };
  return {
    settle,
    arrive,
    auth,
    /** The fake Kilo, with `kilo`. */
    kilo,
    /** The bearer token each role sends, for a test's own requests. */
    token: (who) => tokens[who],
    /** The headers a call carries: the browser session for sharing, and the
     * bearer token otherwise. */
    credential,
    organizations,
    owner,
    member,
    env,
    db,
    profiles,
    pages,
    projects,
    faults,
    hooks,
    jobs,
    call,
    /** A call signed with the browser session, as when a person moves a Page
     * into a shared place. */
    asPerson: (who, operation, args) => call(who, operation, args, true),
    rest,
    oldGateway,
    mcp,
    key,
    createProject,
    seedProjectMember,
    seedPageMember,
    createPage,
    heads,
    revision,
    catalogStorage,
    receiptKey,
    receipt,
    page: (id) => pages.get(id),
    catalog: (principal = owner) => env.CATALOGS.getByName(principal),
  };
}

export const ids = (listing) => listing.body.pages.map((page) => page.page_id).sort();
/** A Catalog entry's location fields. */
export const locationOf = (entry) =>
  Object.fromEntries(
    ["parent_id", "position", "space_id", "project_content", "restore_space_id"]
      .filter((field) => Object.hasOwn(entry, field))
      .map((field) => [field, entry[field]]),
  );

export const shapeOf = async (storage) => shapeState(await storage.get(LOCATION_SHAPE_KEY));
