import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "./agent-id.ts";
import { derivedDocumentId } from "../shared/document-ids.ts";
import { treeIdForDocument } from "../shared/automerge-url.ts";
import {
  PROFILE_AGENT_LABEL,
  PROFILE_ORG_LABEL,
  PROFILE_USER_LABEL,
  agentProfileDocUuid,
  agentProfileTreeId,
  applyProfileValues,
  orgProfileDocUuid,
  orgProfileTreeId,
  profileDisplayChanged,
  profileDocUuid,
  profileGenesis,
  profileTreeId,
  profileWriteStep,
  readProfileDoc,
  resolveProfileUpdate,
  userProfileDocUuid,
  userProfileTreeId,
} from "./profile-doc.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_TREE_ID = /^[0-9a-f]{32}$/;

const SAMPLE_AGENT = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot-42");

test("derived UUIDs and canonical hex tree IDs are deterministic, distinct across kinds, and opaque", async () => {
  const emailPrincipal = "tailscale:alice.smith@example-corp.ts.net";
  const orgId = "org-secret-acme-99";

  const userUuid1 = await userProfileDocUuid(emailPrincipal);
  const userUuid2 = await profileDocUuid({ kind: "user", principal: emailPrincipal });
  assert.equal(userUuid1, userUuid2);
  assert.match(userUuid1, UUID_V4);

  const userTree1 = await userProfileTreeId(emailPrincipal);
  const userTree2 = await profileTreeId({ kind: "user", principal: emailPrincipal });
  assert.equal(userTree1, userTree2);
  assert.match(userTree1, HEX_TREE_ID);
  assert.equal(userTree1, treeIdForDocument(derivedDocumentId(userUuid1)));

  const agentUuid1 = await agentProfileDocUuid(SAMPLE_AGENT);
  const agentUuid2 = await profileDocUuid({ kind: "agent", agentId: SAMPLE_AGENT });
  assert.equal(agentUuid1, agentUuid2);
  assert.match(agentUuid1, UUID_V4);

  const agentTree1 = await agentProfileTreeId(SAMPLE_AGENT);
  const agentTree2 = await profileTreeId({ kind: "agent", agentId: SAMPLE_AGENT });
  assert.equal(agentTree1, agentTree2);
  assert.match(agentTree1, HEX_TREE_ID);
  assert.equal(agentTree1, treeIdForDocument(derivedDocumentId(agentUuid1)));

  const orgUuid1 = await orgProfileDocUuid(IDENTITY_PROVIDER.KILO, orgId);
  const orgUuid2 = await profileDocUuid({
    kind: "org",
    provider: IDENTITY_PROVIDER.KILO,
    organizationId: orgId,
  });
  assert.equal(orgUuid1, orgUuid2);
  assert.match(orgUuid1, UUID_V4);

  const orgTree1 = await orgProfileTreeId(IDENTITY_PROVIDER.KILO, orgId);
  const orgTree2 = await profileTreeId({
    kind: "org",
    provider: IDENTITY_PROVIDER.KILO,
    organizationId: orgId,
  });
  assert.equal(orgTree1, orgTree2);
  assert.match(orgTree1, HEX_TREE_ID);
  assert.equal(orgTree1, treeIdForDocument(derivedDocumentId(orgUuid1)));

  // Distinct across kinds even when raw key text overlaps.
  assert.notEqual(PROFILE_USER_LABEL, PROFILE_AGENT_LABEL);
  assert.notEqual(PROFILE_USER_LABEL, PROFILE_ORG_LABEL);
  assert.notEqual(PROFILE_AGENT_LABEL, PROFILE_ORG_LABEL);

  const userWithAgentId = await userProfileTreeId(SAMPLE_AGENT);
  assert.notEqual(userWithAgentId, agentTree1);

  const userWithOrgPayload = await userProfileTreeId(`${IDENTITY_PROVIDER.KILO}\0${orgId}`);
  assert.notEqual(userWithOrgPayload, orgTree1);

  const orgOtherProvider = await orgProfileTreeId(IDENTITY_PROVIDER.AUTHSU, orgId);
  assert.notEqual(orgOtherProvider, orgTree1);

  // No raw email/principal/org leakage in derived IDs or genesis bytes.
  const userGenesisBytes = Buffer.from(A.save(profileGenesis("user", userUuid1)));
  const orgGenesisBytes = Buffer.from(A.save(profileGenesis("org", orgUuid1)));
  const agentGenesisBytes = Buffer.from(A.save(profileGenesis("agent", agentUuid1)));
  for (const sensitive of ["alice", "smith", "example-corp", "tailscale", orgId, "bot-42"]) {
    assert.equal(userUuid1.includes(sensitive), false);
    assert.equal(userTree1.includes(sensitive), false);
    assert.equal(derivedDocumentId(userUuid1).includes(sensitive), false);
    assert.equal(userGenesisBytes.includes(Buffer.from(sensitive)), false);
    assert.equal(orgGenesisBytes.includes(Buffer.from(sensitive)), false);
    assert.equal(agentGenesisBytes.includes(Buffer.from(sensitive)), false);
  }
});

test("ID derivation validates inputs", async () => {
  await assert.rejects(() => userProfileDocUuid(""), TypeError);
  await assert.rejects(() => userProfileTreeId(""), TypeError);
  await assert.rejects(() => agentProfileDocUuid("not-an-agent"), TypeError);
  await assert.rejects(() => agentProfileDocUuid("agent:unknown:1"), TypeError);
  await assert.rejects(() => agentProfileTreeId("agent:authsu:"), TypeError);
  await assert.rejects(() => orgProfileDocUuid("unknown", "org-1"), TypeError);
  await assert.rejects(() => orgProfileDocUuid(IDENTITY_PROVIDER.KILO, ""), TypeError);
  await assert.rejects(() => orgProfileTreeId(IDENTITY_PROVIDER.KILO, ""), TypeError);
  await assert.rejects(() => profileDocUuid({ kind: "bogus", principal: "x" }), TypeError);
});

test("profileGenesis produces byte-identical saves and heads across repeated calls", async () => {
  const userUuid = await userProfileDocUuid("user:authsu:123");
  const agentUuid = await agentProfileDocUuid(SAMPLE_AGENT);
  const orgUuid = await orgProfileDocUuid(IDENTITY_PROVIDER.AUTHSU, "org-1");

  for (const [kind, uuid] of [
    ["user", userUuid],
    ["agent", agentUuid],
    ["org", orgUuid],
  ]) {
    const first = profileGenesis(kind, uuid);
    const second = profileGenesis(kind, uuid);
    const bytes1 = A.save(first);
    const bytes2 = A.save(second);
    assert.deepEqual(bytes1, bytes2);
    assert.deepEqual(A.getHeads(first), A.getHeads(second));
    assert.equal(A.getHeads(first).length, 1);

    // Merging two independent genesis docs produces the exact same single head.
    const merged = A.merge(A.clone(first), A.clone(second));
    assert.deepEqual(A.getHeads(merged), A.getHeads(first));
    assert.deepEqual(A.save(merged), bytes1);

    assert.equal(first.v, 1);
    assert.equal(first.kind, kind);
    assert.equal(first.displayName, null);
    assert.equal(first.pictureUrl, null);
    assert.equal(first.removed, false);
    if (kind === "agent") {
      assert.equal(first.ownerPrincipal, null);
    } else {
      assert.equal("ownerPrincipal" in first, false);
    }
  }

  assert.throws(() => profileGenesis("invalid", userUuid), TypeError);
  assert.throws(() => profileGenesis("user", "not-a-uuid"), Error);
});

test("readProfileDoc decodes valid docs and rejects malformed inputs", async () => {
  const userUuid = await userProfileDocUuid("user:authsu:read-1");
  const agentUuid = await agentProfileDocUuid(SAMPLE_AGENT);
  const orgUuid = await orgProfileDocUuid(IDENTITY_PROVIDER.OIDC, "org-read");

  assert.deepEqual(readProfileDoc(profileGenesis("user", userUuid)), {
    displayName: null,
    pictureUrl: null,
    removed: false,
  });
  assert.deepEqual(readProfileDoc(profileGenesis("org", orgUuid)), {
    displayName: null,
    pictureUrl: null,
    removed: false,
  });
  assert.deepEqual(readProfileDoc(profileGenesis("agent", agentUuid)), {
    displayName: null,
    pictureUrl: null,
    removed: false,
    ownerPrincipal: null,
  });

  // Round-trip through save/load after updates.
  const updatedAgent = A.change(A.clone(profileGenesis("agent", agentUuid)), (draft) => {
    applyProfileValues(draft, {
      displayName: "Helper Bot",
      pictureUrl: "https://example.test/bot.png",
      removed: false,
      ownerPrincipal: "user:authsu:owner-1",
    });
  });
  assert.deepEqual(readProfileDoc(A.load(A.save(updatedAgent))), {
    displayName: "Helper Bot",
    pictureUrl: "https://example.test/bot.png",
    removed: false,
    ownerPrincipal: "user:authsu:owner-1",
  });

  // Malformed inputs return null.
  for (const bad of [
    null,
    undefined,
    "string",
    42,
    [],
    {},
    { v: 2, kind: "user", displayName: null, pictureUrl: null, removed: false },
    { v: 1, kind: "other", displayName: null, pictureUrl: null, removed: false },
    { v: 1, kind: "user", displayName: 123, pictureUrl: null, removed: false },
    { v: 1, kind: "user", displayName: null, pictureUrl: {}, removed: false },
    { v: 1, kind: "user", displayName: null, pictureUrl: null, removed: "no" },
    {
      v: 1,
      kind: "agent",
      displayName: null,
      pictureUrl: null,
      removed: false,
      ownerPrincipal: "",
    },
    { v: 1, kind: "agent", displayName: null, pictureUrl: null, removed: false, ownerPrincipal: 9 },
  ]) {
    assert.equal(readProfileDoc(bad), null);
  }
});

test("resolveProfileUpdate preserves tombstone fields, updates non-null fields, and clears when active", () => {
  const activeUser = {
    displayName: "Ada Lovelace",
    pictureUrl: "https://example.test/ada.png",
    removed: false,
  };

  // Tombstone with nulls preserves prior displayName and pictureUrl.
  assert.deepEqual(
    resolveProfileUpdate(activeUser, { displayName: null, pictureUrl: null, removed: true }),
    {
      displayName: "Ada Lovelace",
      pictureUrl: "https://example.test/ada.png",
      removed: true,
    },
  );

  // Tombstone with non-null fields updates provided fields and preserves nulls.
  assert.deepEqual(
    resolveProfileUpdate(activeUser, {
      displayName: "Ada (Deactivated)",
      pictureUrl: null,
      removed: true,
    }),
    {
      displayName: "Ada (Deactivated)",
      pictureUrl: "https://example.test/ada.png",
      removed: true,
    },
  );

  // Clearing to null when removed is false clears the fields.
  assert.deepEqual(
    resolveProfileUpdate(activeUser, { displayName: null, pictureUrl: null, removed: false }),
    {
      displayName: null,
      pictureUrl: null,
      removed: false,
    },
  );

  // Un-removing with nulls also clears fields.
  const removedUser = { ...activeUser, removed: true };
  assert.deepEqual(
    resolveProfileUpdate(removedUser, { displayName: null, pictureUrl: null, removed: false }),
    {
      displayName: null,
      pictureUrl: null,
      removed: false,
    },
  );

  // Agent tombstone preserves displayName, pictureUrl, and ownerPrincipal.
  const activeAgent = {
    displayName: "Release Bot",
    pictureUrl: "https://example.test/bot.png",
    removed: false,
    ownerPrincipal: "user:authsu:owner-1",
  };
  assert.deepEqual(
    resolveProfileUpdate(
      activeAgent,
      { displayName: null, pictureUrl: null, removed: true, ownerPrincipal: null },
      true,
    ),
    {
      displayName: "Release Bot",
      pictureUrl: "https://example.test/bot.png",
      removed: true,
      ownerPrincipal: "user:authsu:owner-1",
    },
  );

  // Agent tombstone with non-null ownerPrincipal updates ownerPrincipal.
  assert.deepEqual(
    resolveProfileUpdate(
      activeAgent,
      {
        displayName: null,
        pictureUrl: "https://example.test/bot-v2.png",
        removed: true,
        ownerPrincipal: "user:authsu:owner-2",
      },
      true,
    ),
    {
      displayName: "Release Bot",
      pictureUrl: "https://example.test/bot-v2.png",
      removed: true,
      ownerPrincipal: "user:authsu:owner-2",
    },
  );

  // Initial agent tombstone with ownerPrincipal: null is allowed.
  assert.deepEqual(
    resolveProfileUpdate(
      null,
      { displayName: null, pictureUrl: null, removed: true, ownerPrincipal: null },
      true,
    ),
    {
      displayName: null,
      pictureUrl: null,
      removed: true,
      ownerPrincipal: null,
    },
  );

  // Active agent write without ownerPrincipal is refused.
  assert.throws(
    () =>
      resolveProfileUpdate(
        null,
        { displayName: "Bot", pictureUrl: null, removed: false, ownerPrincipal: null },
        true,
      ),
    TypeError,
  );
  assert.throws(
    () =>
      resolveProfileUpdate(
        activeAgent,
        { displayName: "Bot", pictureUrl: null, removed: false, ownerPrincipal: null },
        true,
      ),
    TypeError,
  );
  // Empty string ownerPrincipal is always refused.
  assert.throws(
    () =>
      resolveProfileUpdate(
        null,
        { displayName: "Bot", pictureUrl: null, removed: true, ownerPrincipal: "" },
        true,
      ),
    TypeError,
  );
  assert.throws(
    () =>
      resolveProfileUpdate(
        null,
        { displayName: "Ada", pictureUrl: null, removed: false, ownerPrincipal: "" },
        false,
      ),
    TypeError,
  );
});

test("profileDisplayChanged detects real changes and applyProfileValues emits zero ops on no-op", async () => {
  const userUuid = await userProfileDocUuid("user:authsu:noop-1");
  let userDoc = A.clone(profileGenesis("user", userUuid));

  // Initial null previous always reports changed.
  assert.equal(
    profileDisplayChanged(null, { displayName: null, pictureUrl: null, removed: false }),
    true,
  );

  // Genesis already holds nulls + removed: false, so no-op write emits zero ops.
  const genesisHeads = A.getHeads(userDoc);
  const unchangedFromGenesis = A.change(userDoc, (draft) => {
    applyProfileValues(draft, { displayName: null, pictureUrl: null, removed: false });
  });
  assert.deepEqual(A.getHeads(unchangedFromGenesis), genesisHeads);
  assert.equal(A.getChanges(userDoc, unchangedFromGenesis).length, 0);
  assert.equal(A.getAllChanges(unchangedFromGenesis).length, A.getAllChanges(userDoc).length);

  // Apply real update.
  const firstValues = {
    displayName: "Grace Hopper",
    pictureUrl: "https://example.test/grace.png",
    removed: false,
  };
  assert.equal(profileDisplayChanged(readProfileDoc(userDoc), firstValues), true);
  userDoc = A.change(userDoc, (draft) => {
    applyProfileValues(draft, firstValues);
  });
  const afterFirstHeads = A.getHeads(userDoc);
  assert.notDeepEqual(afterFirstHeads, genesisHeads);

  // Re-applying identical values reports unchanged and emits zero ops.
  assert.equal(profileDisplayChanged(readProfileDoc(userDoc), firstValues), false);
  const noopDoc = A.change(userDoc, (draft) => {
    applyProfileValues(draft, firstValues);
  });
  assert.deepEqual(A.getHeads(noopDoc), afterFirstHeads);
  assert.equal(A.getChanges(userDoc, noopDoc).length, 0);
  assert.equal(A.getAllChanges(noopDoc).length, A.getAllChanges(userDoc).length);

  // Tombstone transitions removed from false -> true and preserves prior fields directly inside applyProfileValues.
  const tombstoneInput = { displayName: null, pictureUrl: null, removed: true };
  assert.equal(profileDisplayChanged(readProfileDoc(userDoc), tombstoneInput), true);
  userDoc = A.change(userDoc, (draft) => {
    applyProfileValues(draft, tombstoneInput);
  });
  const afterTombstoneHeads = A.getHeads(userDoc);
  assert.deepEqual(readProfileDoc(userDoc), {
    displayName: "Grace Hopper",
    pictureUrl: "https://example.test/grace.png",
    removed: true,
  });

  // Repeated raw tombstone with nulls is a no-op (zero Automerge ops).
  assert.equal(profileDisplayChanged(readProfileDoc(userDoc), tombstoneInput), false);
  const repeatedTombstoneDoc = A.change(userDoc, (draft) => {
    applyProfileValues(draft, tombstoneInput);
  });
  assert.deepEqual(A.getHeads(repeatedTombstoneDoc), afterTombstoneHeads);
  assert.equal(A.getChanges(userDoc, repeatedTombstoneDoc).length, 0);
  assert.equal(A.getAllChanges(repeatedTombstoneDoc).length, A.getAllChanges(userDoc).length);

  // Agent ownerPrincipal change detection, raw tombstone preservation, and write validation.
  const agentUuid = await agentProfileDocUuid(SAMPLE_AGENT);
  let agentDoc = A.clone(profileGenesis("agent", agentUuid));
  assert.throws(
    () =>
      A.change(agentDoc, (draft) => {
        applyProfileValues(draft, {
          displayName: "Bot",
          pictureUrl: null,
          removed: false,
          ownerPrincipal: null,
        });
      }),
    TypeError,
  );
  assert.throws(
    () =>
      A.change(agentDoc, (draft) => {
        applyProfileValues(draft, { displayName: "Bot", pictureUrl: null, removed: false });
      }),
    TypeError,
  );
  assert.throws(
    () => applyProfileValues({}, { displayName: null, pictureUrl: null, removed: false }),
    TypeError,
  );
  const agentV1 = {
    displayName: "Bot",
    pictureUrl: null,
    removed: false,
    ownerPrincipal: "user:authsu:owner-a",
  };
  assert.equal(profileDisplayChanged(readProfileDoc(agentDoc), agentV1, true), true);
  agentDoc = A.change(agentDoc, (draft) => {
    applyProfileValues(draft, agentV1);
  });
  assert.equal(profileDisplayChanged(readProfileDoc(agentDoc), agentV1, true), false);

  const agentV2 = { ...agentV1, ownerPrincipal: "user:authsu:owner-b" };
  assert.equal(profileDisplayChanged(readProfileDoc(agentDoc), agentV2, true), true);
  const agentHeadsV1 = A.getHeads(agentDoc);
  const agentNoop = A.change(agentDoc, (draft) => {
    applyProfileValues(draft, agentV1);
  });
  assert.deepEqual(A.getHeads(agentNoop), agentHeadsV1);
  assert.equal(A.getChanges(agentDoc, agentNoop).length, 0);
  assert.equal(A.getAllChanges(agentNoop).length, A.getAllChanges(agentDoc).length);

  // Raw agent tombstone preserves displayName and ownerPrincipal and is idempotent.
  const agentTombstone = {
    displayName: null,
    pictureUrl: null,
    removed: true,
    ownerPrincipal: null,
  };
  agentDoc = A.change(agentDoc, (draft) => {
    applyProfileValues(draft, agentTombstone);
  });
  assert.deepEqual(readProfileDoc(agentDoc), {
    displayName: "Bot",
    pictureUrl: null,
    removed: true,
    ownerPrincipal: "user:authsu:owner-a",
  });
  const agentTombstoneHeads = A.getHeads(agentDoc);
  const agentTombstoneNoop = A.change(agentDoc, (draft) => {
    applyProfileValues(draft, agentTombstone);
  });
  assert.deepEqual(A.getHeads(agentTombstoneNoop), agentTombstoneHeads);
  assert.equal(A.getChanges(agentDoc, agentTombstoneNoop).length, 0);
});

test("profileWriteStep covers every state x event transition exhaustively", () => {
  const states = ["idle", "fetching", "fetching-dirty", "committing", "committing-dirty"];
  const events = ["hint", "fetched", "failed", "committed"];
  const expected = {
    idle: {
      hint: "fetching",
      fetched: "idle",
      failed: "idle",
      committed: "idle",
    },
    fetching: {
      hint: "fetching-dirty",
      fetched: "committing",
      failed: "idle",
      committed: "fetching",
    },
    "fetching-dirty": {
      hint: "fetching-dirty",
      fetched: "committing-dirty",
      failed: "idle",
      committed: "fetching-dirty",
    },
    committing: {
      hint: "committing-dirty",
      fetched: "committing",
      failed: "idle",
      committed: "idle",
    },
    "committing-dirty": {
      hint: "committing-dirty",
      fetched: "committing-dirty",
      failed: "idle",
      committed: "fetching",
    },
  };

  for (const state of states) {
    for (const event of events) {
      assert.equal(
        profileWriteStep(state, event),
        expected[state][event],
        `${state} + ${event} should -> ${expected[state][event]}`,
      );
    }
  }
});
