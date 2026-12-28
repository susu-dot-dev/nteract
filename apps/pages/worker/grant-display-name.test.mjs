import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./projects-fixture.mjs";
import { seedUserProfile } from "./profiles-fixture.mjs";
import { observeDirectMemberName, rememberDirectMemberName } from "./sharing.ts";

test("only a recipient's provider name fills a bare active grant", () => {
  const principal = "user:test:member";
  const identity = { principal, accountDisplayName: "Recipient" };
  const record = (member) => ({
    acl: { revision: 3, members: { [principal]: { generation: 2, role: "viewer", ...member } } },
  });
  const bare = record();
  assert.deepEqual(observeDirectMemberName(bare, identity), record({ displayName: "Recipient" }));
  assert.deepEqual(
    observeDirectMemberName(record({ displayName: principal }), identity),
    record({ displayName: "Recipient" }),
  );
  assert.deepEqual(
    observeDirectMemberName(record({ displayName: "  " }), identity),
    record({ displayName: "Recipient" }),
  );
  for (const member of [
    { role: "none" },
    { displayName: "Directory name" },
    { email: "claimed@example.invalid" },
  ])
    assert.equal(observeDirectMemberName(record(member), identity), null);
  for (const accountDisplayName of [
    "",
    undefined,
    principal,
    "self@example.invalid",
    "self＠example.invalid",
    "x".repeat(129),
  ])
    assert.equal(
      observeDirectMemberName(bare, {
        principal,
        accountDisplayName,
        displayName: "Fallback",
        email: "claimed@example.invalid",
      }),
      null,
    );
  assert.equal(
    observeDirectMemberName(bare, { ...identity, principal: "user:test:elsewhere" }),
    null,
  );
});

test("a recipient's full provider name upgrades a stored handle or email local-part fallback", () => {
  const principal = "user:kilo:wcoyote";
  const fullName = { principal, accountDisplayName: "Wile E. Coyote" };
  const record = (member) => ({
    acl: { revision: 3, members: { [principal]: { generation: 2, role: "editor", ...member } } },
  });
  assert.deepEqual(
    observeDirectMemberName(record({ displayName: "wcoyote" }), fullName),
    record({ displayName: "Wile E. Coyote" }),
  );
  assert.deepEqual(
    observeDirectMemberName(
      record({ displayName: "wcoyote", email: "wcoyote@example.com" }),
      fullName,
    ),
    record({ displayName: "Wile E. Coyote", email: "wcoyote@example.com" }),
  );
  // Already a full name, non-handle script (e.g. CJK), or already matching needs no write.
  assert.equal(observeDirectMemberName(record({ displayName: "Wile E. Coyote" }), fullName), null);
  assert.equal(observeDirectMemberName(record({ displayName: "Directory Name" }), fullName), null);
  assert.equal(
    observeDirectMemberName(record({ displayName: "山田太郎" }), {
      principal,
      accountDisplayName: "Taro Yamada",
    }),
    null,
  );
  // Another single-token handle does not replace a stored handle.
  assert.equal(
    observeDirectMemberName(record({ displayName: "wcoyote" }), {
      principal,
      accountDisplayName: "coyote",
    }),
    null,
  );
});

test("a name write is optional and repeated reads of a named grant need no storage", async () => {
  const identity = { principal: "account:recipient", accountDisplayName: "Recipient" };
  const bare = { acl: { members: { [identity.principal]: { role: "viewer" } } } };
  let writes = 0;
  const storage = {
    async put() {
      writes++;
    },
    async sync() {
      if (writes === 1) throw Error("Storage unavailable");
    },
  };
  assert.equal(await rememberDirectMemberName(storage, "record", bare, identity), bare);
  const named = await rememberDirectMemberName(storage, "record", bare, identity);
  assert.equal(named.acl.members[identity.principal].displayName, "Recipient");
  assert.equal(await rememberDirectMemberName(storage, "record", named, identity), named);
  assert.equal(writes, 2);
});

for (const resource of ["page", "project"]) {
  test(`an explicit ${resource} open labels only its direct grant and leaves its revision and role intact`, async (t) => {
    const w = await world(t);
    await seedUserProfile(w.profiles, { principal: w.member, displayName: "Fixture Person" });
    const id =
      resource === "page"
        ? (await w.createPage({ title: "Shared" })).body.page_id
        : (await w.createProject("Shared")).project_id;
    const address = { [`${resource}_id`]: id };
    const change = (role) =>
      resource === "page"
        ? w.seedPageMember(id, w.member, role ?? "none")
        : w.seedProjectMember(id, w.member, role ?? "none");
    const roster = async () => (await w.call("owner", `get_${resource}_access`, address)).body;
    const memberOf = (value) =>
      resource === "page"
        ? value.members.find((m) => m.principal === w.member)
        : value.members[w.member];
    const revision = (value) => value.revision ?? value.access.revision;
    const open = () =>
      w.asPerson("member", resource === "page" ? "read_page" : "get_project", address);
    assert.equal(await change("viewer"), 1);
    assert.equal(
      (await w.call("member", resource === "page" ? "list_pages" : "list_projects")).status,
      200,
    );
    assert.equal(memberOf(await roster()).displayName, null);
    assert.equal((await open()).status, 200);
    const named = await roster();
    assert.equal(memberOf(named).displayName, "Fixture Person");
    assert.equal(memberOf(named).role, "viewer");
    assert.equal(memberOf(named).email, undefined);
    assert.equal(revision(named), 1);
    assert.equal((await open()).status, 200);
    assert.deepEqual(await roster(), named);

    assert.equal(await change(null), 2);
    assert.equal(memberOf(await roster()), undefined);
    assert.notEqual((await open()).status, 200);
    assert.equal(await change("commenter"), 3);
    assert.equal(memberOf(await roster()).role, "commenter");
  });
}
