import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CAPABILITIES,
  OBJECT_CAPABILITIES,
  decide,
  pageObject,
  principalOf,
  projectObject,
} from "./authz.ts";

const authzDirectory = fileURLToPath(new URL("../authz/", import.meta.url));
const fixtures = JSON.parse(readFileSync(join(authzDirectory, "fixtures.json"), "utf8"));
const schema = readFileSync(join(authzDirectory, "schema.zed"), "utf8");

/** `type:id` or `type:id#relation` */
function reference(text) {
  const [object, relation] = text.split("#");
  const [type, id] = object.split(":");
  return { type, id, ...(relation && { relation }) };
}
function tuple(text) {
  const [resource, subject] = text.split("@");
  const { type, id, relation } = reference(resource);
  return { resource: { type, id }, relation, subject: reference(subject) };
}
const subjectRef = ({ type, id }) => ({ type, id });

/**
 * The relation copy a host would lease, built from a case's tuples: the
 * object's relations, its project's relations, and each principal's
 * organization and group memberships with their lease expiry.
 */
function leasedCopy(fixture, { leases = true } = {}) {
  const tuples = fixture.relationships.map(tuple);
  const target = reference(fixture.object);
  const relationsOf = (type, id) => {
    const relations = {};
    for (const entry of tuples)
      if (entry.resource.type === type && entry.resource.id === id)
        (relations[entry.relation] ??= []).push(subjectRef(entry.subject));
    return relations;
  };
  const relations = relationsOf(target.type, target.id);
  const withOrgAdmin = (rels) => {
    if (!rels.org?.length) return rels;
    return {
      ...rels,
      org_admin: [
        ...(rels.org_admin ?? []),
        ...rels.org
          .filter((subject) => subject.type === "organization")
          .map((subject) => ({ type: "organization-admin", id: subject.id })),
      ],
    };
  };
  const project = relations.project?.[0];
  const ancestors = [];
  if (target.type === "page") {
    const seen = new Set([target.id]);
    let next = relations.parent?.[0];
    while (next && next.type === "page" && !seen.has(next.id)) {
      seen.add(next.id);
      const ancestorRelations = relationsOf("page", next.id);
      ancestors.push({
        type: "page",
        id: next.id,
        revision: 0,
        relations: ancestorRelations,
        ...(leases &&
          fixture.ancestor_valid_until !== undefined && {
            valid_until: fixture.ancestor_valid_until,
          }),
      });
      next = ancestorRelations.parent?.[0];
    }
  }
  const object = {
    type: target.type,
    id: target.id,
    revision: fixture.revision,
    lifecycle: fixture.lifecycle,
    relations: target.type === "project" ? withOrgAdmin(relations) : relations,
    container: project
      ? {
          type: "project",
          id: project.id,
          revision: 0,
          relations: withOrgAdmin(relationsOf("project", project.id)),
          ...(leases &&
            fixture.container_valid_until !== undefined && {
              valid_until: fixture.container_valid_until,
            }),
        }
      : null,
    ...(ancestors.length ? { ancestors } : {}),
  };
  const memberships = (subject) =>
    tuples
      .filter(
        (entry) =>
          (["organization", "group"].includes(entry.resource.type) &&
            entry.relation === "member") ||
          (entry.resource.type === "organization" && entry.relation === "admin"),
      )
      .filter((entry) => entry.subject.type === "user" && entry.subject.id === subject.id)
      .map((entry) => ({
        type: entry.relation === "admin" ? "organization-admin" : entry.resource.type,
        id: entry.resource.id,
        expires_at: fixtures.now + fixtures.membership_lease_ms,
      }));
  return { object, memberships };
}

function principalFor(entry, memberships, { write = entry.credential === "write" } = {}) {
  const subject = reference(entry.subject);
  return {
    id: subject.id,
    expires_at: fixtures.now + fixtures.credential_ms,
    can_write: write,
    memberships: [
      ...memberships(subject),
      ...(entry.expired_memberships ?? []).map((text) => ({
        ...reference(text),
        expires_at: fixtures.now - 1,
      })),
    ],
  };
}

test("every fixture case decides as recorded", () => {
  let rows = 0;
  for (const fixture of fixtures.cases) {
    const { object, memberships } = leasedCopy(fixture);
    for (const entry of fixture.principals) {
      rows++;
      const label = `${fixture.name}: ${entry.subject} (${entry.credential})`;
      const decision = decide(
        principalFor(entry, memberships),
        entry.actor_chain ?? [],
        object,
        fixtures.now,
      );
      assert.deepEqual(decision.capabilities, entry.capabilities, label);
      assert.equal(decision.revision, fixture.revision, label);
      assert.equal(decision.authority_token, null, label);
      if (entry.basis) assert.deepEqual(decision.basis, entry.basis, label);
      if (entry.valid_until !== undefined)
        assert.equal(decision.valid_until, entry.valid_until, label);
      if (!entry.capabilities.length) assert.equal(decision.valid_until, null, label);
    }
  }
  assert.ok(rows >= 40, `fixture table has ${rows} rows`);
});

test("fixture cases cover the required shapes", () => {
  const names = fixtures.cases.map((fixture) => fixture.name).join("\n");
  for (const required of [
    /owner/,
    /editor/,
    /viewer/,
    /project roles/,
    /direct/,
    /company view/,
    /Trash/,
    /deleted/,
    /tombstone/,
    /group/,
    /agent/,
  ])
    assert.match(names, required);
  const subjects = fixtures.cases.flatMap((fixture) => fixture.principals);
  assert.ok(
    subjects.some((entry) => entry.subject === "user:mallory" && !entry.capabilities.length),
  );
  for (const fixture of fixtures.cases)
    for (const entry of fixture.principals)
      for (const capability of entry.capabilities)
        assert.ok(OBJECT_CAPABILITIES[reference(fixture.object).type].includes(capability));
});

test("decide() is pure: the actor chain never widens and the input is unchanged", () => {
  const fixture = fixtures.cases.find((entry) => entry.object === "page:company");
  const { object, memberships } = leasedCopy(fixture);
  const before = structuredClone(object);
  const principal = principalFor({ subject: "user:dana", credential: "write" }, memberships);
  const plain = decide(principal, [], object, fixtures.now);
  assert.deepEqual(decide(principal, ["agent:kilo", "agent:other"], object, fixtures.now), plain);
  assert.deepEqual(decide(principal, [], object, fixtures.now), plain);
  assert.deepEqual(object, before);
  // At the membership lease's expiry the decision has lapsed.
  assert.deepEqual(decide(principal, [], object, plain.valid_until).capabilities, []);
});

test("decide() fails closed on credentials and objects it can't read", () => {
  const object = leasedCopy(fixtures.cases[0]).object;
  const alice = { id: "alice", expires_at: fixtures.now + 1, can_write: true, memberships: [] };
  assert.equal(decide(alice, [], object, fixtures.now).capabilities.length, 11);
  for (const principal of [
    undefined,
    { ...alice, id: undefined },
    { ...alice, expires_at: fixtures.now },
    { ...alice, expires_at: Number.NaN },
  ])
    assert.deepEqual(decide(principal, [], object, fixtures.now).capabilities, []);
  for (const unreadable of [
    undefined,
    { ...object, type: "notebook" },
    { ...object, lifecycle: "missing" },
  ])
    assert.deepEqual(decide(alice, [], unreadable, fixtures.now).capabilities, []);
  // A membership without a lease never counts.
  const company = leasedCopy(
    fixtures.cases.find((entry) => entry.object === "page:company"),
  ).object;
  const unleased = {
    id: "dana",
    expires_at: fixtures.now + 1,
    can_write: true,
    memberships: [{ type: "organization", id: "anaconda" }],
  };
  assert.deepEqual(decide(unleased, [], company, fixtures.now).capabilities, []);
});

// ---------------------------------------------------------------------------
// schema.zed

/** definition name { relation r: ...; permission p = ... } without comments. */
function parseSchema(text) {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const definitions = {};
  for (const match of stripped.matchAll(/definition\s+([a-z_][a-z0-9_/]*)\s*\{([^}]*)\}/g)) {
    const body = match[2];
    definitions[match[1]] = {
      relations: Object.fromEntries(
        [...body.matchAll(/relation\s+([a-z_][a-z0-9_]*)\s*:\s*([^\n]+)/g)].map((entry) => [
          entry[1],
          entry[2].split("|").map((type) => type.trim()),
        ]),
      ),
      permissions: Object.fromEntries(
        [...body.matchAll(/permission\s+([a-z_][a-z0-9_]*)\s*=\s*([^\n]+)/g)].map((entry) => [
          entry[1],
          entry[2].trim(),
        ]),
      ),
    };
  }
  return definitions;
}

test("schema.zed declares the model decide() implements", () => {
  const definitions = parseSchema(schema);
  assert.deepEqual(Object.keys(definitions).sort(), [
    "group",
    "organization",
    "page",
    "project",
    "user",
  ]);
  assert.deepEqual(Object.keys(definitions.organization.relations).sort(), ["admin", "member"]);
  assert.deepEqual(definitions.group.relations, { member: ["user"] });
  const shared = ["user", "group#member", "organization#member"];
  for (const type of ["project", "page"]) {
    const { relations, permissions } = definitions[type];
    assert.deepEqual(relations.org, ["organization"]);
    assert.deepEqual(relations.owner, ["user"]);
    assert.deepEqual(relations.editor, shared);
    assert.deepEqual(relations.viewer, shared);
    const capabilities = Object.keys(permissions).filter((name) => CAPABILITIES.includes(name));
    assert.deepEqual(capabilities.sort(), [...OBJECT_CAPABILITIES[type]].sort(), type);
  }
  assert.deepEqual(definitions.page.relations.project, ["project"]);
  assert.equal(definitions.page.relations.parent, undefined);
  assert.deepEqual(definitions.page.relations.removed, ["user"]);
  assert.deepEqual(definitions.page.relations.commenter, shared);
  // The proposal's rewrites.
  const { project, page } = definitions;
  assert.equal(project.permissions.administer, "owner + org->admin");
  assert.equal(project.permissions.contribute, "administer + editor");
  assert.equal(project.permissions.comment_items, "contribute + commenter");
  assert.equal(project.permissions.read_items, "contribute + commenter + viewer");
  assert.equal(page.permissions.inherited_edit, undefined);
  assert.equal(page.permissions.inherited_comment, undefined);
  assert.equal(page.permissions.inherited_read, undefined);
  assert.equal(page.permissions.administer, "owner + project->administer");
  assert.equal(page.permissions.edit, "administer + (editor - removed) + project->contribute");
  assert.equal(page.permissions.comment, "edit + (commenter - removed) + project->comment_items");
  assert.equal(page.permissions.read, "comment + (viewer - removed) + project->read_items");
  assert.equal(page.permissions.share, "administer");
  assert.match(schema, /either a `project` or an `owner`, never both/);
});

/** A zed validation file: schema, relationships and assertions. */
function validationFile(schemaText, relationships, assertTrue, assertFalse) {
  const block = (text) =>
    text
      .split("\n")
      .map((line) => (line ? `  ${line}` : ""))
      .join("\n");
  const list = (items) =>
    items.length ? items.map((item) => `\n    - ${JSON.stringify(item)}`).join("") : " []";
  return [
    `schema: |-\n${block(schemaText.trimEnd())}`,
    `relationships: |-\n${block(relationships.join("\n"))}`,
    `assertions:\n  assertTrue:${list(assertTrue)}\n  assertFalse:${list(assertFalse)}`,
    "",
  ].join("\n");
}

/**
 * The `zed` on `path` when it is SpiceDB's CLI, otherwise why it is not.
 * The Zed editor also installs a `zed` command, and it opens whatever
 * argument it is given, so a binary inside an `.app` bundle is never run.
 * SpiceDB's `zed version` prints `client: zed v0.x.y` (or `zed (devel)`).
 */
function findSpicedbZed(path = process.env.PATH ?? "") {
  let command;
  for (const directory of path.split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(directory, "zed"), constants.X_OK);
      command = realpathSync(join(directory, "zed"));
      break;
    } catch {}
  }
  if (!command) return { reason: "zed is not installed" };
  if (/\.app(\/|$)/i.test(command))
    return { reason: `zed is the Zed editor (${command}), not SpiceDB's CLI` };
  const probe = spawnSync(command, ["version"], {
    encoding: "utf8",
    env: { ...process.env, PATH: path },
  });
  if (probe.status === 0 && /^(?:client: )?zed (?:v?\d|\(devel\))/m.test(probe.stdout))
    return { command };
  return { reason: `zed at ${command} is not SpiceDB's CLI` };
}

const spicedbZed = findSpicedbZed();

test("findSpicedbZed accepts only SpiceDB's zed and never runs an editor bundle", () => {
  const directory = mkdtempSync(join(tmpdir(), "pages-zed-"));
  try {
    const install = (name, script) => {
      const bin = join(directory, name);
      const file = join(bin, "zed");
      mkdirSync(bin, { recursive: true });
      writeFileSync(file, `#!/bin/sh\n${script}\n`);
      chmodSync(file, 0o755);
      return bin;
    };
    const marker = join(directory, "editor-ran");
    const spicedb = install("spicedb", 'echo "client: zed v0.30.0"');
    const devel = install("devel", 'echo "client: zed (devel)"');
    const other = install("other", 'echo "something else"');
    const failing = install("failing", 'echo "client: zed v0.30.0"; exit 1');
    const editor = install("Zed.app/Contents/MacOS", `touch ${marker}`);
    assert.equal(findSpicedbZed(spicedb).command, realpathSync(join(spicedb, "zed")));
    assert.equal(findSpicedbZed(devel).command, realpathSync(join(devel, "zed")));
    assert.match(findSpicedbZed(other).reason, /not SpiceDB's CLI/);
    assert.match(findSpicedbZed(failing).reason, /not SpiceDB's CLI/);
    // The editor's `zed` is a symlink into the bundle, as Homebrew installs it.
    const linked = join(directory, "linked");
    mkdirSync(linked);
    symlinkSync(join(editor, "zed"), join(linked, "zed"));
    assert.match(findSpicedbZed(linked).reason, /Zed editor/);
    assert.match(findSpicedbZed(editor).reason, /Zed editor/);
    assert.equal(existsSync(marker), false, "the editor binary must not be executed");
    assert.equal(findSpicedbZed(join(directory, "missing")).reason, "zed is not installed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  "SpiceDB computes the same relation decisions as decide() on every fixture",
  { skip: spicedbZed.reason && `${spicedbZed.reason}; schema.zed was only parsed structurally` },
  (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pages-authz-"));
    try {
      const files = [];
      let assertions = 0;
      for (const [index, fixture] of fixtures.cases.entries()) {
        if (fixture.spicedb) continue;
        // SpiceDB sees relations only: no lifecycle overlay, no credential
        // ceiling, no lease on the project copy. decide() answers the same
        // question with an active lifecycle and a write credential.
        const { object, memberships } = leasedCopy(fixture, { leases: false });
        const active = { ...object, lifecycle: "active" };
        const assertTrue = [];
        const assertFalse = [];
        const type = reference(fixture.object).type;
        for (const entry of fixture.principals) {
          const relationDecision = decide(
            principalFor(entry, memberships, { write: true }),
            [],
            active,
            fixtures.now,
          ).capabilities;
          for (const capability of OBJECT_CAPABILITIES[type])
            (relationDecision.includes(capability) ? assertTrue : assertFalse).push(
              `${fixture.object}#${capability}@${entry.subject}`,
            );
        }
        assertions += assertTrue.length + assertFalse.length;
        const file = join(directory, `case-${index}.yaml`);
        writeFileSync(
          file,
          validationFile(
            schema,
            fixture.relationships,
            [...new Set(assertTrue)],
            [...new Set(assertFalse)],
          ),
        );
        files.push(file);
      }
      const result = spawnSync(spicedbZed.command, ["validate", "--fail-on-warn", ...files], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      t.diagnostic(`zed validate: ${files.length} cases, ${assertions} assertions`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("human org_admin overrides org-shared Projects and Pages, never private/standalone/agents", () => {
  const now = 1_000_000;
  const ns = "user:authsu";
  const org = { id: "org-acme", name: "Acme", namespace: ns };
  const adminHuman = {
    principal: `${ns}:admin`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [{ ...org, role: "admin", expiresAt: now + 60_000 }],
  };
  const adminAgent = {
    ...adminHuman,
    actor: { id: "agent:authsu:bot-1" },
  };
  const memberHuman = {
    principal: `${ns}:member`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [{ ...org, role: "member", expiresAt: now + 60_000 }],
  };
  const projectOwner = {
    principal: `${ns}:owner`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [{ ...org, role: "member", expiresAt: now + 60_000 }],
  };
  const creatorHuman = {
    principal: `${ns}:creator`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [{ ...org, role: "member", expiresAt: now + 60_000 }],
  };

  const orgSharedProject = {
    space_id: "prj_shared",
    owner: projectOwner.principal,
    acl: {
      revision: 1,
      members: {},
      organizationAccess: { ...org, role: "editor" },
    },
  };
  const privateProject = {
    space_id: "prj_private",
    owner: projectOwner.principal,
    acl: { revision: 1, members: {} },
  };

  // Human org_admin gets full Project capabilities on org-shared Project.
  const sharedProjDecision = decide(
    principalOf(adminHuman),
    [],
    projectObject(orgSharedProject),
    now,
  );
  assert.equal(sharedProjDecision.basis.relation, "org_admin");
  for (const cap of ["administer", "share", "edit", "trash", "restore", "purge"])
    assert.ok(sharedProjDecision.capabilities.includes(cap), `expected ${cap}`);

  // Human org_admin gets nothing on another user's private Project.
  assert.deepEqual(
    decide(principalOf(adminHuman), [], projectObject(privateProject), now).capabilities,
    [],
  );

  // Human org_admin gets nothing on another user's standalone Page.
  const standalonePage = {
    pageId: "page-standalone",
    owner: projectOwner.principal,
    deleted: false,
    acl: { revision: 0, members: {} },
  };
  assert.deepEqual(
    decide(principalOf(adminHuman), [], pageObject(standalonePage, adminHuman.principal), now)
      .capabilities,
    [],
  );

  // Agent acting for org_admin never receives org_admin override.
  const agentProjDecision = decide(
    principalOf(adminAgent),
    [],
    projectObject(orgSharedProject),
    now,
  );
  assert.equal(agentProjDecision.basis.relation, "editor");
  for (const cap of ["administer", "share", "edit", "trash"])
    assert.equal(agentProjDecision.capabilities.includes(cap), false, `agent must not get ${cap}`);

  // Page inside org-shared Project created by a teammate, downgraded to viewer.
  const sharedContainer = {
    ...projectObject(orgSharedProject),
    organizationAccess: orgSharedProject.acl.organizationAccess,
    members: orgSharedProject.acl.members,
    valid_until: now + 60_000,
  };
  const sharedTeammatePage = {
    pageId: "page-shared-team",
    owner: projectOwner.principal,
    creator: { principal: creatorHuman.principal },
    deleted: false,
    acl: { revision: 2, members: {}, peopleRoleOverride: "viewer" },
    projectAccess: sharedContainer,
  };

  // Human org_admin retains override even with peopleRoleOverride: "viewer".
  const adminPageDecision = decide(
    principalOf(adminHuman),
    [],
    pageObject(sharedTeammatePage, adminHuman.principal),
    now,
  );
  assert.equal(adminPageDecision.basis.relation, "org_admin");
  for (const cap of ["administer", "share", "edit", "trash", "restore", "purge"])
    assert.ok(adminPageDecision.capabilities.includes(cap), `admin expected ${cap}`);

  // Agent acting for org_admin is downgraded to viewer by peopleRoleOverride.
  const adminAgentPageDecision = decide(
    principalOf(adminAgent),
    [],
    pageObject(sharedTeammatePage, adminAgent.principal),
    now,
  );
  assert.deepEqual(adminAgentPageDecision.capabilities, ["read"]);

  // Project creator is neutral on teammates' Pages inside org-shared Projects.
  const ownerOnTeammatePage = decide(
    principalOf(projectOwner),
    [],
    pageObject(sharedTeammatePage, projectOwner.principal),
    now,
  );
  assert.deepEqual(ownerOnTeammatePage.capabilities, ["read"]);

  // Regular org member is also downgraded to viewer.
  const memberPageDecision = decide(
    principalOf(memberHuman),
    [],
    pageObject(sharedTeammatePage, memberHuman.principal),
    now,
  );
  assert.deepEqual(memberPageDecision.capabilities, ["read"]);

  // Private Project creator keeps full owner rights even with peopleRoleOverride: "viewer".
  const privateContainer = {
    ...projectObject(privateProject),
    members: privateProject.acl.members,
    valid_until: now + 60_000,
  };
  const privateTeammatePage = {
    ...sharedTeammatePage,
    projectAccess: privateContainer,
  };
  const privateOwnerDecision = decide(
    principalOf(projectOwner),
    [],
    pageObject(privateTeammatePage, projectOwner.principal),
    now,
  );
  assert.equal(privateOwnerDecision.basis.relation, "owner");
  for (const cap of ["administer", "share", "edit", "trash", "restore", "purge"])
    assert.ok(privateOwnerDecision.capabilities.includes(cap), `private owner expected ${cap}`);

  // Non-owner Page creator in an editor Project receives trash/restore/purge
  // without move_within/move_out (cross-owner move_page is out of scope).
  const creatorOnOwnPage = decide(
    principalOf(creatorHuman),
    [],
    pageObject(
      { ...sharedTeammatePage, acl: { revision: 2, members: {} } },
      creatorHuman.principal,
    ),
    now,
  );
  assert.deepEqual(creatorOnOwnPage.capabilities, [
    "read",
    "comment",
    "edit",
    "share",
    "trash",
    "restore",
    "purge",
    "create_items",
  ]);
  for (const cap of ["move_within", "move_out", "administer"])
    assert.equal(creatorOnOwnPage.capabilities.includes(cap), false, `must not grant ${cap}`);
});

test("separate Page delete ACL: creators, org admins, editors, and agents on active and trashed Pages", () => {
  const now = 1_000_000;
  const ns = "authsu";
  const org = { id: "org-1", namespace: ns, expiresAt: now + 60_000, role: "member" };
  const adminOrg = { ...org, role: "admin" };
  const projectOwner = {
    principal: `${ns}:owner`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [org],
  };
  const creatorHuman = {
    principal: `${ns}:creator`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [org],
  };
  const otherEditor = {
    principal: `${ns}:editor`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [org],
  };
  const orgAdminHuman = {
    principal: `${ns}:admin`,
    namespace: ns,
    canWrite: true,
    expiresAt: now + 60_000,
    organizations: [adminOrg],
  };
  const orgAdminAgent = { ...orgAdminHuman, actor: { id: "agent:authsu:admin-bot" } };
  const creatorEditorAgent = { ...creatorHuman, actor: { id: "agent:authsu:creator-bot" } };

  const makeContainer = (peopleRole, agentPolicy = null) =>
    projectObject({
      space_id: "prj-1",
      owner: projectOwner.principal,
      acl: {
        revision: 1,
        organizationAccess: {
          namespace: ns,
          id: "org-1",
          role: peopleRole === "contractor" ? "commenter" : peopleRole,
        },
        peopleDefaultRole: peopleRole,
        ...(agentPolicy ? { agentPolicy } : {}),
        members: {
          [otherEditor.principal]: { role: "editor", generation: 1 },
        },
      },
    });

  const makePage = (lifecycle, container, extra = {}) => ({
    pageId: "11111111-1111-4111-8111-111111111111",
    owner: projectOwner.principal,
    creator: { principal: creatorHuman.principal },
    deleted: lifecycle === "trashed",
    ...(lifecycle === "trashed" ? { trash: { trashedAt: "2026-12-29T00:00:00Z" } } : {}),
    acl: { revision: 2, members: {}, ...extra.acl },
    projectAccess: { ...container, valid_until: now + 60_000 },
  });

  // 1. Non-owner creator in editor and contractor Projects gets trash/restore/purge
  //    on active Pages and read/restore/purge on trashed Pages (never move_within/move_out).
  for (const role of ["editor", "contractor"]) {
    const container = makeContainer(role);
    const active = decide(
      principalOf(creatorHuman),
      [],
      pageObject(makePage("active", container), creatorHuman.principal),
      now,
    );
    for (const cap of ["read", "comment", "edit", "share", "trash", "restore", "purge"])
      assert.ok(active.capabilities.includes(cap), `${role} active creator expected ${cap}`);
    for (const cap of ["move_within", "move_out"])
      assert.equal(
        active.capabilities.includes(cap),
        false,
        `${role} active creator must not get ${cap}`,
      );

    const trashed = decide(
      principalOf(creatorHuman),
      [],
      pageObject(makePage("trashed", container), creatorHuman.principal),
      now,
    );
    assert.deepEqual(trashed.capabilities, ["read", "restore", "purge"], `${role} trashed creator`);
  }

  // 2. Non-owner creator in viewer/commenter Projects does NOT get trash/restore/purge.
  for (const role of ["viewer", "commenter"]) {
    const container = makeContainer(role);
    const active = decide(
      principalOf(creatorHuman),
      [],
      pageObject(makePage("active", container), creatorHuman.principal),
      now,
    );
    for (const cap of ["trash", "restore", "purge", "move_within", "move_out"])
      assert.equal(
        active.capabilities.includes(cap),
        false,
        `${role} active creator must not get ${cap}`,
      );

    const trashed = decide(
      principalOf(creatorHuman),
      [],
      pageObject(makePage("trashed", container), creatorHuman.principal),
      now,
    );
    assert.deepEqual(trashed.capabilities, [], `${role} trashed creator cannot restore or purge`);
  }

  // 3. Non-creator Project editor can edit, cannot trash/restore/purge.
  {
    const container = makeContainer("viewer");
    const active = decide(
      principalOf(otherEditor),
      [],
      pageObject(makePage("active", container), otherEditor.principal),
      now,
    );
    assert.ok(active.capabilities.includes("edit"));
    for (const cap of ["trash", "restore", "purge"])
      assert.equal(
        active.capabilities.includes(cap),
        false,
        `non-creator editor must not get ${cap}`,
      );
    const trashed = decide(
      principalOf(otherEditor),
      [],
      pageObject(makePage("trashed", container), otherEditor.principal),
      now,
    );
    assert.deepEqual(
      trashed.capabilities,
      [],
      "non-creator editor cannot see/restore trashed Page",
    );
  }

  // 4. Human org_admin on org-shared Project gets trash/restore/purge on active
  //    and trashed Pages even with peopleRoleOverride: "viewer".
  {
    const container = makeContainer("viewer");
    const extra = { acl: { revision: 3, members: {}, peopleRoleOverride: "viewer" } };
    const active = decide(
      principalOf(orgAdminHuman),
      [],
      pageObject(makePage("active", container, extra), orgAdminHuman.principal),
      now,
    );
    for (const cap of ["trash", "restore", "purge"])
      assert.ok(active.capabilities.includes(cap), `org_admin active expected ${cap}`);
    const trashed = decide(
      principalOf(orgAdminHuman),
      [],
      pageObject(makePage("trashed", container, extra), orgAdminHuman.principal),
      now,
    );
    assert.deepEqual(trashed.capabilities, ["read", "administer", "restore", "purge"]);

    // Agent acting for org_admin does NOT receive org_admin delete override.
    const agentActive = decide(
      principalOf(orgAdminAgent),
      [],
      pageObject(makePage("active", container, extra), orgAdminAgent.principal),
      now,
    );
    for (const cap of ["trash", "restore", "purge"])
      assert.equal(
        agentActive.capabilities.includes(cap),
        false,
        `org_admin agent must not get ${cap}`,
      );
    const agentTrashed = decide(
      principalOf(orgAdminAgent),
      [],
      pageObject(makePage("trashed", container, extra), orgAdminAgent.principal),
      now,
    );
    assert.deepEqual(agentTrashed.capabilities, [], "org_admin agent cannot restore/purge");
  }

  // 5. Creator's agent obeys agentPolicy and agentRoleOverride.
  {
    const editPolicy = {
      create: true,
      self: "editor",
      own_user: "editor",
      other_agent: "viewer",
      other_user: "viewer",
    };
    const containerEdit = makeContainer("editor", editPolicy);
    const activeAllowed = decide(
      principalOf(creatorEditorAgent),
      [],
      pageObject(makePage("active", containerEdit), creatorEditorAgent.principal),
      now,
    );
    for (const cap of ["trash", "restore", "purge"])
      assert.ok(
        activeAllowed.capabilities.includes(cap),
        `creator agent with editor policy expected ${cap}`,
      );

    const activeCapped = decide(
      principalOf(creatorEditorAgent),
      [],
      pageObject(
        makePage("active", containerEdit, {
          acl: { revision: 3, members: {}, agentRoleOverride: "commenter" },
        }),
        creatorEditorAgent.principal,
      ),
      now,
    );
    for (const cap of ["trash", "restore", "purge"])
      assert.equal(
        activeCapped.capabilities.includes(cap),
        false,
        `capped creator agent must not get ${cap}`,
      );

    const trashedCapped = decide(
      principalOf(creatorEditorAgent),
      [],
      pageObject(
        makePage("trashed", containerEdit, {
          acl: { revision: 3, members: {}, agentRoleOverride: "viewer" },
        }),
        creatorEditorAgent.principal,
      ),
      now,
    );
    assert.deepEqual(
      trashedCapped.capabilities,
      ["read"],
      "viewer-capped creator agent keeps read only and cannot restore/purge",
    );

    const viewPolicy = {
      create: false,
      self: "viewer",
      own_user: "viewer",
      other_agent: "viewer",
      other_user: "viewer",
    };
    const containerView = makeContainer("editor", viewPolicy);
    const activeViewPolicy = decide(
      principalOf(creatorEditorAgent),
      [],
      pageObject(makePage("active", containerView), creatorEditorAgent.principal),
      now,
    );
    for (const cap of ["trash", "restore", "purge"])
      assert.equal(
        activeViewPolicy.capabilities.includes(cap),
        false,
        `view-policy creator agent must not get ${cap}`,
      );
  }
});
