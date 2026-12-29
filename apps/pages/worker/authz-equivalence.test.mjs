import assert from "node:assert/strict";
import { test } from "node:test";
import { pageAccess, pageDecision, pageGrant, pageRelation } from "./access.ts";
import {
  legacyDisclosesDeletion,
  legacyLeaseExpiresAt,
  legacyPageAccess,
  legacyPageGrant,
  legacySpaceOwner,
} from "./access-legacy-fixture.mjs";
import { NO_ACTOR_CHAIN, decide, heldRelation, principalOf, projectObject } from "./authz.ts";

// decide() must reproduce the access rules it replaced, exactly, on every
// combination of record and credential the old rules distinguished.

const now = 1_000_000;
const principal = "ns:person";
const owner = "ns:owner";
const company = { domain: "anaconda.com", namespace: "ns" };

const lifecycles = {
  missing: null,
  active: {},
  trashed: { deleted: true, trash: { trashedAt: "2026-10-01T00:00:00Z" } },
  deletedBeforeTrash: { deleted: true },
  purged: { deleted: true, trash: { trashedAt: "2026-10-01T00:00:00Z" }, purged: true },
};
// The principal's own row on the Page. "owner" makes them the record's owner.
const rows = {
  owner: "owner",
  editor: { role: "editor", generation: 2 },
  viewer: { role: "viewer", generation: 1 },
  tombstone: { role: "none", generation: 3 },
  generationZero: { role: "viewer", generation: 0 },
  unknownRole: { role: "admin", generation: 1 },
  nullRow: null,
  stringRow: "viewer",
  stranger: undefined,
};
const expiries = {
  valid: now + 10_000,
  expired: now - 1,
  boundary: now,
  missing: undefined,
  notANumber: Number.NaN,
};
const namespaces = { ns: "ns", other: "other" };

// Page records hold no location; the owner's Catalog records it.
function record(lifecycle, row) {
  if (lifecycles[lifecycle] === null) return undefined;
  const members = {
    // Bystanders: another grant and another tombstone on the same Page.
    "ns:bystander": { role: "editor", generation: 1 },
    "ns:removed": { role: "none", generation: 2 },
  };
  if (rows[row] !== undefined && rows[row] !== "owner") members[principal] = rows[row];
  return {
    pageId: "4d6c2c0e-5a43-4a3e-9e43-0d2f6f8c9b11",
    owner: rows[row] === "owner" ? principal : owner,
    acl: {
      revision: 4,
      members,
    },
    ...lifecycles[lifecycle],
  };
}

function* matrix() {
  for (const lifecycle of Object.keys(lifecycles))
    for (const row of Object.keys(rows))
      for (const expiry of Object.keys(expiries))
        for (const canWrite of [true, false])
          for (const namespace of Object.keys(namespaces))
            yield {
              label: { lifecycle, row, expiry, canWrite, namespace },
              metadata: record(lifecycle, row),
              identity: {
                principal,
                canWrite,
                expiresAt: expiries[expiry],
                namespace: namespaces[namespace],
              },
            };
}

test("decide() reproduces pageAccess, pageGrant, the lease bound and disclosure on every combination", (t) => {
  let cases = 0;
  let readable = 0;
  for (const { label, metadata, identity } of matrix()) {
    cases++;
    const options = { now };
    const message = JSON.stringify(label);
    const expected = legacyPageAccess(metadata, identity, options);
    assert.deepStrictEqual(pageAccess(metadata, identity, options), expected, message);
    assert.deepStrictEqual(
      pageGrant(metadata, identity.principal),
      legacyPageGrant(metadata, identity.principal),
      message,
    );
    if (expected.canRead) {
      readable++;
      assert.equal(
        pageDecision(metadata, identity, options).valid_until,
        legacyLeaseExpiresAt(metadata, identity, options),
        message,
      );
    }
    if (metadata) {
      const relation = pageRelation(metadata, identity.principal);
      assert.equal(relation !== "none", legacyDisclosesDeletion(metadata, principal), message);
      assert.equal(relation === "owner", metadata.owner === principal, message);
    }
  }
  // 5 lifecycles × 9 rows × 5 expiries × 2 write scopes × 2 namespaces.
  assert.equal(cases, 900);
  t.diagnostic(`equivalence matrix: ${cases} combinations, ${readable} readable`);
});

test("decide() reproduces the owner-only Space checks for authenticated callers", () => {
  const space = {
    space_id: "prj_8f62cd68-a040-4ac0-ad23-c0afb5c0a2f2",
    owner,
    acl: { revision: 0, members: {} },
  };
  for (const caller of [owner, principal, "other:owner"])
    for (const canWrite of [true, false]) {
      const identity = { principal: caller, canWrite, expiresAt: now + 1 };
      const capabilities = decide(
        principalOf(identity),
        NO_ACTOR_CHAIN,
        projectObject(space),
        now,
      ).capabilities;
      assert.equal(capabilities.includes("read"), legacySpaceOwner(space, caller));
      assert.equal(
        heldRelation(projectObject(space), caller) === "owner",
        legacySpaceOwner(space, caller),
      );
    }
});

test("decide() ignores legacy domainView/domainAccess and refuses an identity without a principal", () => {
  const metadata = {
    ...record("active", "stranger"),
    acl: { revision: 4, members: {}, domainView: company },
  };
  const identity = {
    principal,
    canWrite: false,
    expiresAt: now + 10,
    namespace: "ns",
    domainAccess: { ...company, expiresAt: now + 500 },
  };
  assert.equal(legacyPageAccess(metadata, identity, { now }).canRead, true);
  assert.equal(pageAccess(metadata, identity, { now }).canRead, false);
  assert.equal(pageAccess(metadata, { ...identity, principal: undefined }, { now }).canRead, false);
});

test("Space checks now also require an unexpired credential, as Page checks always have", () => {
  const space = {
    space_id: "prj_8f62cd68-a040-4ac0-ad23-c0afb5c0a2f2",
    owner,
    acl: { revision: 0, members: {} },
  };
  const identity = { principal: owner, canWrite: true, expiresAt: now };
  assert.equal(legacySpaceOwner(space, owner), true);
  assert.deepEqual(
    decide(principalOf(identity), NO_ACTOR_CHAIN, projectObject(space), now).capabilities,
    [],
  );
});

/** Counts every inspection of a members object: lookups, presence checks and
 * enumeration. */
function countedMembers(members) {
  const counts = { inspections: 0, enumerations: 0 };
  const proxy = new Proxy(members, {
    get(target, key, receiver) {
      counts.inspections++;
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      counts.inspections++;
      return Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      counts.inspections++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys(target) {
      counts.enumerations++;
      return Reflect.ownKeys(target);
    },
  });
  return { proxy, counts };
}

test("a decision inspects only the caller's member row, however many tombstones the ACL holds", (t) => {
  const measure = (tombstones, row) => {
    const members = Object.fromEntries(
      Array.from({ length: tombstones }, (_, index) => [
        `ns:removed-${index}`,
        { role: "none", generation: 2 },
      ]),
    );
    if (row) members[principal] = row;
    const { proxy, counts } = countedMembers(members);
    const metadata = {
      pageId: "4d6c2c0e-5a43-4a3e-9e43-0d2f6f8c9b11",
      owner,
      acl: { revision: 1001, members: proxy },
    };
    const identity = {
      principal,
      canWrite: true,
      expiresAt: now + 10_000,
      namespace: "ns",
    };
    const decision = pageDecision(metadata, identity, { now });
    const afterDecide = { ...counts };
    pageAccess(metadata, identity, { now });
    const afterAccess = { ...counts };
    pageRelation(metadata, principal);
    return { decision, decide: afterDecide, access: afterAccess, relation: { ...counts } };
  };
  for (const row of [
    undefined,
    { role: "viewer", generation: 1 },
    { role: "none", generation: 3 },
  ]) {
    const small = measure(10, row);
    const large = measure(1000, row);
    assert.deepEqual(large.decision, small.decision);
    for (const step of ["decide", "access", "relation"]) {
      assert.deepEqual(large[step], small[step], `${step} with row ${JSON.stringify(row)}`);
      assert.equal(large[step].enumerations, 0);
    }
    // One presence check and, when the row exists, one read.
    assert.ok(large.decide.inspections <= 2, JSON.stringify(large.decide));
    t.diagnostic(
      `1000 tombstones, row ${JSON.stringify(row ?? null)}: decide ${large.decide.inspections}, ` +
        `decide+pageAccess ${large.access.inspections}, +pageRelation ${large.relation.inspections} inspections, 0 enumerations`,
    );
  }
});

test("projectObject without member rows grants only the owner", () => {
  const record = { space_id: "prj_guard", owner: "user:owner", acl: { revision: 3 } };
  const object = projectObject(record);
  assert.deepEqual(Object.keys(object.relations).sort(), [
    "commenter",
    "editor",
    "org_admin",
    "owner",
    "viewer",
  ]);
  assert.equal(object.relations.owner.length, 1);
  assert.deepEqual(object.relations.editor, []);
  assert.deepEqual(object.relations.viewer, []);
  assert.equal(heldRelation(object, "user:member"), "none");
  assert.equal(heldRelation(object, "user:owner"), "owner");
});
